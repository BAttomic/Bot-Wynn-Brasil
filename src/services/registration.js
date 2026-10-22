import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import { collections } from '../db/mongo.js';
import { wynn, isRateLimited, isAmbiguousPlayer, isUuid } from '../wynn/api.js';
import { getConfig } from '../config/guildConfig.js';
import { optional } from '../config/env.js';
import { audit } from './audit.js';
import { isHigherRank } from './guildData.js';
import { findBan, findExemption, recordBan, BAN_REASON_BLACKLIST_GUILD } from './bans.js';
import { loadGuildIndex, allyRoleIds } from './guildList.js';
import { applyAllyRole, ensureAllyRole, ALLIES_ROLE_ID } from './allyRoles.js';
import { ensurePanel } from './panels.js';
import { logoAttachment, brandWithLogo } from '../util/assets.js';
import { log } from '../util/log.js';
import { pick } from '../util/i18n.js';
import { stripNickTag } from '../util/format.js';
import { plainMentions } from '../util/plainMentions.js';

export { stripNickTag };

export const BUTTON_ID = 'registro:verificar';
export const MODAL_ID = 'registro:modal';
export const NICK_FIELD = 'nick';

const PANEL_STATE_ID = 'registrationPanel';

// Quanto tempo o "registrar todos pelo apelido" pode varrer numa rodada.
//
// Era um teto de 150 CONSULTAS, e ele mentia sobre o que limita de verdade: o
// que acaba não são requisições, é o token da interação do Discord, que morre em
// 15 minutos. Contar tempo deixa a rodada ir até onde der — num servidor com
// centenas de não-registrados, 150 consultas nunca terminavam o serviço, e o
// resultado era gente com conta na API vivendo sem vínculo (que é justamente o
// que este botão existe para impedir). Os 10 minutos deixam 5 de folga para a
// resposta final e para o retrato que vem depois dela.
const RUN_BUDGET_MS = 10 * 60_000;

// De quantas em quantas consultas o progresso é publicado no painel. A 0,6s por
// consulta isso é uma edição a cada ~15s: o suficiente para não parecer travado,
// longe o bastante do rate limit do Discord.
const PROGRESS_EVERY = 25;

// Canais citados no painel de registro. Mention <#id> aponta para o canal e
// nunca pinga ninguém. IDs fixos, no mesmo espírito de staticPanels.js.
const RECRUIT_CHANNEL = '1309848293278486578';
const STATUS_CHANNEL = '1524920847637155861';

/**
 * O que PODE ser um nick do Minecraft: letras, números e `_`, até 20.
 *
 * Vive aqui porque é a regra do registro, e o registro é a única fonte de
 * identidade do bot. Serve para dois fins:
 *
 *  1. recusar o que nunca existiria (`Ninja no celular` tem espaços — não é
 *     nick, é apelido de Discord);
 *  2. evitar a consulta à API para algo que já sabemos que não é nick. Numa
 *     varredura de centenas de membros isso é a diferença entre caber no rate
 *     limit e não caber.
 *
 * @param {string} nick
 * @returns {boolean}
 */
export function isValidNick(nick) {
  return /^\w{1,20}$/.test(String(nick ?? '').trim());
}

/**
 * Os nomes pelos quais vale tentar achar alguém na API, do mais para o menos
 * confiável. São TRÊS campos diferentes no Discord, e usar só um deles fazia o
 * bot ignorar gente que estava com o nick à vista:
 *
 *  - `nickname`   — o apelido no servidor. Pode estar vazio.
 *  - `globalName` — o "display name", que é o nome que todo mundo VÊ na lista de
 *                   membros quando não há apelido. Era ignorado por completo.
 *  - `username`   — o @handle. Desde 2023 é sempre minúsculo e aceita ponto, e
 *                   por isso sozinho não representa mais o nome de ninguém: um
 *                   handle `gwen.zzy` nem passa no teste de nick válido.
 *
 * Sai sem repetição (comparando sem caixa, já que a API é caso-insensível na
 * busca) e só com o que poderia ser um nick — normalmente uma ou duas entradas.
 *
 * @param {import('discord.js').GuildMember} member
 * @returns {string[]}
 */
export function nickCandidates(member) {
  const brutos = [member.nickname, member.user?.globalName, member.user?.username];
  const vistos = new Set();
  const out = [];
  for (const bruto of brutos) {
    // Descasca a TAG: quem já foi renomeado para `[GsW] Fulano` tem `Fulano`
    // como nick, e sem isto a consulta iria com o colchete e não acharia nada.
    const nick = stripNickTag(bruto);
    if (!isValidNick(nick)) continue;
    const chave = nick.toLowerCase();
    if (vistos.has(chave)) continue;
    vistos.add(chave);
    out.push(nick);
  }
  return out;
}

// A nossa guilda ainda vem do ambiente: ela é uma só e não muda. As OUTRAS
// (black-list e aliadas) vivem no banco, geridas por `/guilds` — ver
// services/guildList.js.
function isOurGuild(g) {
  const ourUuid = optional('WYNN_GUILD_UUID');
  const ourPrefix = optional('WYNN_GUILD_PREFIX');
  return (!!ourUuid && g.uuid === ourUuid) || (!!ourPrefix && g.prefix === ourPrefix);
}

/**
 * 'member'  = está na nossa guilda
 * 'ally'    = está numa guilda aliada
 * 'banned'  = está numa guilda da black-list
 * 'neutral' = nenhuma delas (sem guilda ou em outra qualquer)
 *
 * A ordem importa: a black-list vence tudo, e a nossa guilda vem antes de
 * aliada — se alguém aparecer nas duas listas por engano, ser nosso ganha.
 *
 * Assíncrona porque a lista de guildas mora no banco; o índice é cacheado em
 * memória, então na prática isto não custa I/O.
 * @returns {Promise<'member'|'ally'|'neutral'|'banned'>}
 */
export async function classifyPlayer(player) {
  const g = player?.guild;
  if (!g) return 'neutral';
  const idx = await loadGuildIndex();
  // UUID é imutável; o prefixo pode ser trocado pelo dono, então serve só de
  // reforço. Qualquer um dos dois batendo já classifica.
  if (idx.blacklistUuids.has(g.uuid) || idx.blacklistPrefixes.has(g.prefix)) return 'banned';
  if (isOurGuild(g)) return 'member';
  if (idx.allyByUuid.has(g.uuid) || idx.allyByPrefix.has(g.prefix)) return 'ally';
  return 'neutral';
}

/** A guilda aliada de um jogador, ou null. */
export async function allyGuildOf(player) {
  const g = player?.guild;
  if (!g) return null;
  const idx = await loadGuildIndex();
  return idx.allyByUuid.get(g.uuid) ?? idx.allyByPrefix.get(g.prefix) ?? null;
}

/**
 * A TAG que vai na frente do apelido: a da guilda do jogador, QUALQUER que seja
 * — a nossa inclusa. `null` só para quem está sem guilda.
 */
export function nickTagOf(player) {
  return player?.guild?.prefix ?? null;
}

/**
 * A TAG de um vínculo, com o que se sabe neste ciclo.
 *
 * O roster baixado agora é a fonte mais fresca e vence tudo. Sem roster, vale a
 * TAG gravada na última consulta do jogador (`members.guildTag`) — MENOS quando
 * ela é de uma guilda cujo roster acabou de ser baixado: se a pessoa ainda
 * estivesse lá, teria aparecido nele. É assim que quem sai da WnBR perde o
 * `[WnBR]` no mesmo ciclo, em vez de esperar a próxima consulta.
 *
 * Mora aqui porque registro, roleSync e /reconciliar precisam concordar, senão
 * um escreve `[WnBR] Fulano` e o outro "conserta" para `Fulano`.
 *
 * @param {{rosterTag?: string|null, stored?: string|null, freshPrefixes: Set<string>}} p
 * @returns {string|null}
 */
export function currentGuildTag({ rosterTag = null, stored = null, freshPrefixes }) {
  if (rosterTag) return rosterTag;
  if (stored && !freshPrefixes.has(stored)) return stored;
  return null;
}

// Cargos que cada classificação DEVE ter. O membro da guilda também é da
// comunidade — a recíproca não vale: o neutro tem só o de comunidade.
//
// O aliado é um neutro com identificação: mesmo acesso, mais o cargo de aliado,
// que é aplicado à parte (ver applyAllyRole).
const ROLES_BY_KIND = {
  member: ['guildMember', 'community'],
  ally: ['community'],
  neutral: ['community'],
  banned: [],
  // Sem registro não é uma classificação: é a AUSÊNCIA de uma. O cargo de
  // comunidade atesta "esta pessoa provou que é dona de uma conta do
  // WynnCraft", e quem nunca se registrou não provou nada. Só existe pelo
  // /reconciliar, que enxerga o servidor inteiro e não só quem tem vínculo.
  unregistered: [],
};

const ALL_CLASSIFICATION_KEYS = ['guildMember', 'community', 'banned'];

const KIND_LABEL = {
  member: 'Membro da Wynn Brasil',
  ally: 'Aliado',
  neutral: 'Neutro',
};

// Garante que o membro tenha EXATAMENTE um dos três cargos de classificação.
// Um banido também perde o cargo de comunidade: o acesso dele é só a black-list.
//
// Os cargos de RANK (Capitão, Estrategista, Chefe, Líder) NUNCA entram aqui.
// Eles saem do nick que a pessoa digitou, que ninguém verificou — dar Capitão a
// quem só escreveu o nick de um Capitão seria entregar a guilda. Rank é sempre
// aplicado à mão pela staff; o bot no máximo avisa (ver peakRank em roleSync).
// O 4º argumento é o cargo de aliado. Ele é opcional de
// propósito: quem não passa nada (ban.js, warn.js) está dizendo "esta pessoa não
// é aliada", e o cargo de aliada que ela porventura tivesse é retirado.
export async function applyClassificationRoles(member, cfg, kind, allyRoleId = null) {
  const wantedKeys = ROLES_BY_KIND[kind] ?? [];
  const wantedIds = wantedKeys.map((k) => cfg.roles?.[k]).filter(Boolean);

  // O banido fica sem nenhum dos três: o cargo de banido é aplicado à parte
  // (abaixo) e o acesso dele vem só do override de canal na black-list.
  const bannedId = cfg.roles?.banned;
  const removeIds = ALL_CLASSIFICATION_KEYS.map((k) => cfg.roles?.[k])
    .filter(Boolean)
    .filter((id) => !wantedIds.includes(id) && !(kind === 'banned' && id === bannedId));

  for (const id of removeIds) {
    if (member.roles.cache.has(id)) await member.roles.remove(id).catch(() => {});
  }
  if (kind === 'banned' && bannedId && !member.roles.cache.has(bannedId)) {
    await member.roles.add(bannedId).catch(() => {});
  }
  for (const id of wantedIds) {
    if (!member.roles.cache.has(id)) await member.roles.add(id).catch(() => {});
  }

  // Exatamente um cargo de aliada, ou nenhum. Sempre: é isto que tira o `[TAG]`
  // de quem saiu da guilda aliada, entrou na nossa, ou foi banido.
  // O cargo fixo entra sempre na lista: sem isso, tirar a última aliada deixaria
  // o cargo com quem era dela, porque nenhuma guilda apontaria mais para ele.
  const conhecidos = [...new Set([...(await allyRoleIds()), ALLIES_ROLE_ID])];
  await applyAllyRole(member, conhecidos, kind === 'ally' ? allyRoleId : null);

  if (kind === 'banned') return bannedId;
  if (kind === 'ally' && allyRoleId) return allyRoleId;
  return wantedIds[0] ?? null;
}

/** Limite do Discord para apelido de membro. */
const NICK_MAX = 32;

/**
 * O apelido que a pessoa DEVE ter no Discord: `[TAG] Fulano`, com a TAG da
 * guilda dela — `[WnBR]` para os nossos, a da guilda de fora para os outros.
 * Quem está sem guilda fica com o nick puro. Torna a guilda legível na lista de
 * membros e em qualquer menção, sem ninguém abrir o perfil.
 *
 * Existe como função única porque três lugares precisam concordar sobre isso —
 * o registro, o roleSync e o /reconciliar. Se cada um montasse a string, o
 * painel de reconciliação passaria a vida "corrigindo" o que o job acabou de
 * escrever.
 *
 * @param {string} username  nick do WynnCraft, na grafia da API
 * @param {string|null} [tag]  prefixo da guilda; null = sem guilda
 * @returns {string}
 */
export function expectedNickname(username, tag = null) {
  if (!tag) return username;
  const comTag = `[${tag}] ${username}`;
  // Nick do Wynncraft vai a 20 e TAG a 4, então isto não deveria disparar; se
  // um dia disparar, o nick puro é melhor que um apelido truncado no meio.
  return comTag.length <= NICK_MAX ? comTag : username.slice(0, NICK_MAX);
}

// Deixa o apelido no Discord igual ao esperado (nick, com a TAG da guilda na
// frente se a pessoa estiver em uma).
//
// Falha silenciosamente em dois casos que o Discord não deixa contornar: o dono
// do servidor nunca pode ser renomeado por um bot, e nem quem tem cargo acima do
// cargo do bot. Não é erro do registro, então não atrapalha o resto.
export async function syncNickname(member, username, tag = null) {
  if (!member?.manageable) return false;
  const alvo = expectedNickname(username, tag);
  if (member.nickname === alvo) return true;
  const ok = await member.setNickname(alvo).then(() => true).catch(() => false);
  if (!ok) log.warn(`Não consegui renomear ${member.user?.tag ?? member.id} para "${alvo}".`);
  return ok;
}

// Só o registro de um NEUTRO (ou aliado) vira aviso: é um recruta em potencial.
//
// Vai para `recruitAlerts`, um canal de staff — e não para o de recrutamento,
// que é público e onde o próprio candidato está lendo o painel. Sem esse canal
// configurado, cai no log de auditoria.
//
// Um banido não gera mensagem nenhuma, em canal nenhum. Basta um print vazar
// para a regra da black-list virar pública, e aí quem é da guilda proibida passa
// a saber que precisa sair dela antes de se registrar.
// O aliado entra aqui junto com o neutro: antes desta lista existir ele ERA um
// neutro, e sumir do aviso seria perder informação que a staff já tinha.
async function notifyRecruitAlert(client, cfg, { player, kind, discordId }) {
  if (kind !== 'neutral' && kind !== 'ally') return;
  const channelId = cfg.channels?.recruitAlerts ?? cfg.channels?.logs;
  if (!channelId) return;
  const channel = await client.channels.fetch(channelId).catch(() => null);
  if (!channel) return;

  const guildLine = player.guild
    ? `[${player.guild.prefix}] ${player.guild.name} — ${player.guild.rank}`
    : 'Sem guilda';
  // Canal de staff: sem ping nenhum, nem menção clicável (ver util/plainMentions.js).
  const quem = await plainMentions(client, channel.guild, `<@${discordId}>`);

  await channel
    .send({
      embeds: [
        {
          title: kind === 'ally' ? '🤝 Aliado registrado' : '🆕 Possível novo membro',
          color: kind === 'ally' ? 0x1abc9c : 0x95a5a6,
          description:
`**Discord:** ${quem}
**Nick:** \`${player.username}\`
**Guilda atual:** \`${guildLine}\`
**Guerras (conta inteira):** \`${player.globalData?.wars ?? 0}\`
**Nível total:** \`${player.globalData?.totalLevel ?? 0}\``,
          thumbnail: { url: `https://visage.surgeplay.com/bust/350/${player.username}` },
          timestamp: new Date().toISOString(),
        },
      ],
      allowedMentions: { parse: [] },
    })
    .catch(() => {});
}

/**
 * Núcleo do vínculo, agnóstico de quem disparou. Escreve o vínculo, aplica
 * classificação/cargo/apelido e devolve o resultado — sem texto de UI.
 *
 * @param {object} args
 * @param {import('discord.js').Client}       args.client
 * @param {string}                            args.guildId
 * @param {string}                            args.targetDiscordId  dono do vínculo
 * @param {import('discord.js').GuildMember?} args.targetMember     para aplicar cargo/apelido
 * @param {string}                            args.rawNick
 * @param {string?}                           [args.actorId]  quem forçou (staff), se houver
 * @param {boolean}                           [args.force]    sobrescreve vínculos conflitantes
 * @returns {Promise<{ok: boolean, error?: string, kind?: string, roleId?: string|null, player?: object, replaced?: object|null}>}
 */
async function performLink({ client, guildId, targetDiscordId, targetMember, rawNick, actorId, force = false, silent = false }) {
  const nick = rawNick.trim();
  // O UUID só chega pelo /forcelink (o modal corta em 20 caracteres). É a saída
  // da staff para o nick que nem a Mojang desempata.
  if (!isValidNick(nick) && !isUuid(nick)) {
    return {
      ok: false,
      code: 'invalid_nick',
      error: 'Nick inválido. Use apenas letras, números e `_` (até 20 caracteres).',
      errorEn: 'Invalid username. Use letters, numbers and `_` only (up to 20 characters).',
    };
  }

  // Rate limit NÃO é "não existe". Sem esta distinção, uma janela de 429 fazia o
  // registro dizer a gente de verdade que o nick dela não existe — e a pessoa
  // ficava tentando escrever de outro jeito um nick que estava certo.
  let player = null;
  let apiDown = false;
  let ambiguous = null;
  try {
    player = await wynn.player(nick);
  } catch (e) {
    apiDown = isRateLimited(e);
    // Nick que pertence a mais de uma conta e que a API não resolveu sozinha.
    // Vincular no chute seria dar a conta de alguém a outra pessoa, então o
    // caminho é dizer quais são os candidatos e deixar a staff vincular pelo
    // UUID no /forcelink.
    if (isAmbiguousPlayer(e)) ambiguous = e.choices ?? [];
    if (!apiDown && !ambiguous) throw e;
  }
  if (ambiguous) {
    const nomes = ambiguous.map((c) => `\`${c.username ?? c.uuid}\``).join(', ');
    return {
      ok: false,
      code: 'ambiguous',
      error: `O nick **${nick}** corresponde a mais de uma conta do WynnCraft${nomes ? ` (${nomes})` : ''}. Escreva o nick com a grafia exata (maiúsculas inclusas) ou peça à staff para vincular pelo UUID.`,
      errorEn: `The username **${nick}** matches more than one WynnCraft account${nomes ? ` (${nomes})` : ''}. Type it with the exact spelling (capitalisation included) or ask the staff to link you by UUID.`,
    };
  }
  if (apiDown) {
    return {
      ok: false,
      code: 'api_unavailable',
      error: 'A API do WynnCraft está limitando as consultas agora. Tente de novo em um minuto — não é problema com o seu nick.',
      errorEn: 'The WynnCraft API is rate limiting right now. Try again in a minute — nothing is wrong with your username.',
    };
  }
  if (!player || !player.uuid) {
    return {
      ok: false,
      code: 'not_found',
      error: `Não encontrei o jogador **${nick}** na API do WynnCraft. Confira a escrita do nick.`,
      errorEn: `I couldn't find the player **${nick}** in the WynnCraft API. Check the spelling.`,
    };
  }

  const members = collections.members();
  const byUuid = await members.findOne({ uuid: player.uuid });
  const byDiscord = await members.findOne({ discordId: targetDiscordId });

  // Conflitos: no fluxo normal são erro; no forçado, a staff assume e sobrescreve.
  if (byUuid && byUuid.discordId !== targetDiscordId && !force) {
    return {
      ok: false,
      code: 'conflict',
      error: 'Essa conta do WynnCraft já está vinculada a outro usuário. Fale com a staff se for engano.',
      errorEn: 'This WynnCraft account is already linked to someone else. Talk to the staff if this is a mistake.',
    };
  }
  if (byDiscord && byDiscord.uuid !== player.uuid && !force) {
    return {
      ok: false,
      code: 'conflict',
      error: `Seu Discord já está vinculado a **${byDiscord.username}**. Peça à staff um \`/unlink\` para trocar.`,
      errorEn: `Your Discord is already linked to **${byDiscord.username}**. Ask the staff for an \`/unlink\` to switch.`,
    };
  }

  // Ao forçar sobre conflitos, apaga os vínculos antigos para não colidir com os
  // índices únicos (uuid, discordId) na hora do upsert.
  const replaced = [];
  if (force) {
    if (byUuid && byUuid.discordId !== targetDiscordId) replaced.push(byUuid);
    if (byDiscord && byDiscord.uuid !== player.uuid) replaced.push(byDiscord);
    for (const doc of replaced) await members.deleteOne({ _id: doc._id });
  }

  // A lista de banidos vem antes da guilda: quem já foi banido continua banido,
  // mesmo que hoje esteja sem guilda ou dentro da nossa. E cada tentativa reforça
  // o par (uuid, discord), então trocar de conta ou de Discord só amplia a teia.
  const priorBan = await findBan({ uuid: player.uuid, discordId: targetDiscordId });
  // Isenção da staff vem antes de tudo: sem isto, bastava a pessoa se registrar
  // de novo para `classifyPlayer` reconhecer a guilda proibida e recriar o
  // banimento. Continuar nela isento não vira 'member' — vira 'neutral', o mesmo
  // que qualquer um de fora, e é o `inGuild` que decide se sobe para membro.
  const exemption = await findExemption({ uuid: player.uuid, discordId: targetDiscordId });
  let kind = await classifyPlayer(player);
  if (exemption) {
    if (kind === 'banned') kind = 'neutral';
  } else if (priorBan || kind === 'banned') {
    kind = 'banned';
    await recordBan({
      uuid: player.uuid,
      username: player.username,
      discordId: targetDiscordId,
      reason: priorBan?.reason ?? BAN_REASON_BLACKLIST_GUILD,
    });
  }

  const now = new Date();
  // O endpoint de player devolve o rank em MAIÚSCULAS ("OWNER"); o de guilda usa
  // minúsculas. Normalizamos aqui para o resto do bot comparar sem surpresa.
  const rank = player.guild?.rank ? player.guild.rank.toLowerCase() : null;

  // Só interessa a guilda aliada de quem REALMENTE é aliado: um banido ou um
  // membro nosso não carrega `[TAG]` de ninguém.
  const allyGuild = kind === 'ally' ? await allyGuildOf(player) : null;

  const set = {
    uuid: player.uuid,
    discordId: targetDiscordId,
    username: player.username,
    inGuild: kind === 'member',
    guildRank: rank,
    classification: kind,
    allyGuildUuid: allyGuild?.uuid ?? null,
    // A guilda de agora, para a TAG do apelido de quem não aparece em nenhum
    // roster que o roleSync baixa (ver currentGuildTag).
    guildTag: nickTagOf(player),
    guildTagCheckedAt: now,
  };
  if (kind === 'member' && isHigherRank(rank, byUuid?.peakRank)) {
    set.peakRank = rank;
    set.peakRankAt = now;
  }

  await members.updateOne(
    { uuid: player.uuid },
    { $set: set, $setOnInsert: { linkedAt: now, communitySince: now, guildWars: 0 } },
    { upsert: true },
  );

  const cfg = await getConfig(guildId);
  let roleId = null;
  if (targetMember?.roles?.add) {
    // O cargo de aliado é o mesmo para todas as aliadas (ver services/allyRoles.js).
    const allyRoleId = allyGuild
      ? await ensureAllyRole(targetMember.guild, cfg, allyGuild).catch(() => null)
      : null;
    roleId = await applyClassificationRoles(targetMember, cfg, kind, allyRoleId);
    // A TAG sai da guilda REAL do jogador, não do `kind`: um banido isento
    // continua na guilda proibida e continua sendo identificado por ela.
    await syncNickname(targetMember, player.username, nickTagOf(player));
  }

  // Em registro em massa (silent) não geramos aviso de recruta nem uma linha de
  // auditoria por pessoa — só o resumo, a cargo de quem disparou a varredura.
  if (silent) return { ok: true, kind, roleId, player, replaced: replaced[0] ?? null };

  await notifyRecruitAlert(client, cfg, { player, kind, discordId: targetDiscordId });

  // Banimento não deixa rastro no log: o canal tem leitores demais.
  if (kind !== 'banned') {
    const quem = actorId
      ? `🔗 <@${actorId}> vinculou **forçadamente** <@${targetDiscordId}> → **${player.username}** (${KIND_LABEL[kind]}).`
      : `🔗 <@${targetDiscordId}> vinculou **${player.username}** → ${KIND_LABEL[kind]}.`;
    await audit(client, guildId, quem);
  }

  return { ok: true, kind, roleId, player, replaced: replaced[0] ?? null };
}

// Vincula o nick ao Discord de quem clicou e devolve o texto de confirmação
// (a interação já respondeu de forma ephemeral por quem chamou).
//
// Responde no idioma do Discord de quem clicou. O texto do BANIDO é o mesmo dos
// dois lados por um motivo: ele precisa ser indistinguível de um sucesso comum,
// e uma tradução mais seca ou mais curta já seria uma pista.
export async function linkAndClassify(interaction, rawNick) {
  const res = await performLink({
    client: interaction.client,
    guildId: interaction.guildId,
    targetDiscordId: interaction.user.id,
    targetMember: interaction.member,
    rawNick,
  });
  if (!res.ok) return pick(interaction, { pt: res.error, en: res.errorEn ?? res.error });

  const nome = res.player.username;
  // O banimento é SILENCIOSO: confirmação comum, sem citar cargo, guilda ou
  // motivo, e sem sugerir candidatura, que só chamaria atenção.
  if (res.kind === 'banned') {
    return pick(interaction, {
      pt: `Conta **${nome}** vinculada com sucesso!`,
      en: `Account **${nome}** linked successfully!`,
    });
  }

  const roleNote = res.roleId
    ? pick(interaction, { pt: ` Cargo <@&${res.roleId}> aplicado.`, en: ` Role <@&${res.roleId}> applied.` })
    : '';

  if (res.kind === 'member') {
    return pick(interaction, {
      pt: `Conta **${nome}** vinculada! Bem-vindo de volta, membro da **Wynn Brasil**.${roleNote}`,
      en: `Account **${nome}** linked! Welcome back, **Wynn Brasil** member.${roleNote}`,
    });
  }
  if (res.kind === 'ally') {
    return pick(interaction, {
      pt: `Conta **${nome}** vinculada! Você foi reconhecido como **aliado** da Wynn Brasil.${roleNote}`,
      en: `Account **${nome}** linked! You've been recognised as a Wynn Brasil **ally**.${roleNote}`,
    });
  }
  return pick(interaction, {
    pt: `Conta **${nome}** vinculada! Quer entrar na guilda? Vá ao canal de recrutamento e clique em **Enviar candidatura**.${roleNote}`,
    en: `Account **${nome}** linked! Want to join the guild? Head to the recruitment channel and click **Enviar candidatura**.${roleNote}`,
  });
}

/**
 * Vínculo forçado pela staff: registra `targetDiscordId` na conta `rawNick`,
 * sobrescrevendo vínculos conflitantes. Devolve um resumo para a staff.
 * @returns {Promise<string>}
 */
export async function forceLink({ interaction, targetUser, targetMember, rawNick }) {
  const res = await performLink({
    client: interaction.client,
    guildId: interaction.guildId,
    targetDiscordId: targetUser.id,
    targetMember,
    rawNick,
    actorId: interaction.user.id,
    force: true,
  });
  if (!res.ok) return res.error;

  const linhas = [
    `Vínculo forçado: <@${targetUser.id}> → **${res.player.username}**.`,
    `Classificação: **${KIND_LABEL[res.kind] ?? 'BANIDO'}**${res.roleId && res.kind !== 'banned' ? ` · cargo <@&${res.roleId}> aplicado` : ''}.`,
  ];
  if (res.replaced) {
    linhas.push(`⚠️ Substituiu o vínculo anterior de **${res.replaced.username}** (<@${res.replaced.discordId}>).`);
  }
  if (!targetMember) {
    linhas.push('⚠️ O usuário não está no servidor, então nenhum cargo foi aplicado — só o registro no banco.');
  }
  return linhas.join('\n');
}

/**
 * Varredura completa do servidor, em duas fases:
 *
 *  A. **Sem vínculo** → olha o apelido na API do Wynn e, se o jogador existir,
 *     cria o vínculo (a mesma lógica do registro, disparada pela staff).
 *  B. **Com vínculo** → confere se o `username` guardado ainda é o nick atual da
 *     pessoa. Quem trocou de nome no jogo tinha o nome ANTIGO gravado para
 *     sempre, e o pior é que o /reconciliar então "corrigia" o apelido no
 *     Discord de volta para o nome velho. Para quem está em roster o nome sai de
 *     graça do roster já baixado; só quem não aparece em roster nenhum (os
 *     neutros) custa uma consulta — e ela é feita pelo UUID, que é imutável.
 *
 * Ter as duas fases num lugar só é o que sustenta a regra: ninguém no servidor
 * fica com conta na API e sem vínculo, nem com vínculo apontando para um nick
 * que não existe mais.
 *
 * Usa `force: false` de propósito: se o apelido de alguém casa com uma conta já
 * vinculada a outra pessoa, o vínculo do dono NÃO é roubado — a colisão só entra
 * no resumo. Roubar exige o `/forcelink` individual, uma decisão consciente.
 *
 * A API serializa e espaça as chamadas sozinha, então não há throttle extra
 * aqui. O limite da rodada é de TEMPO (ver RUN_BUDGET_MS), não de consultas: a
 * varredura vai até o fim da lista se couber no orçamento, e quem sobrar fica
 * para o próximo clique. `onProgress` recebe o resumo parcial de tempos em
 * tempos, para quem chamou mostrar que a coisa anda.
 *
 * @param {import('discord.js').Guild} guild
 * @param {{ actorId?: string, budgetMs?: number, onProgress?: (s: object) => any, canonicalByUuid?: Map<string,string> }} [opts]
 * @returns {Promise<object>} resumo contado por categoria
 */
export async function sweepMembers(guild, {
  actorId,
  budgetMs = RUN_BUDGET_MS,
  onProgress = null,
  canonicalByUuid = new Map(),
} = {}) {
  await guild.members.fetch().catch(() => {});
  const linked = await collections.members()
    .find({}, { projection: { discordId: 1, uuid: 1, username: 1 } })
    .toArray();
  const linkedDiscord = new Set(linked.map((l) => l.discordId));

  const inicio = Date.now();
  const summary = {
    scanned: 0, already: 0, registered: 0, notFound: 0, invalid: 0, conflicts: 0, ambiguous: 0, failed: 0,
    lookups: 0, remaining: 0, rateLimited: false, timedOut: false,
    // Fase B: vínculos conferidos e quantos estavam com o nick desatualizado.
    revalidated: 0, renamed: 0, renames: [],
    byKind: { member: 0, ally: 0, neutral: 0, banned: 0 },
  };

  const noPrazo = () => Date.now() - inicio <= budgetMs;
  const progresso = async () => {
    if (!onProgress) return;
    try {
      await onProgress(summary);
    } catch {
      // Progresso é enfeite: se a edição da mensagem falhar, a varredura segue.
    }
  };

  for (const member of guild.members.cache.values()) {
    if (member.user.bot) continue;
    summary.scanned += 1;
    if (linkedDiscord.has(member.id)) {
      summary.already += 1;
      continue;
    }

    // Apelido, display name e @handle. Nenhum deles podendo ser nick, a pessoa
    // nem chega à API — é a maioria dos casos num servidor grande ("Ninja no
    // celular", "joão | BR", emojis), e era isso que enchia a fila de
    // requisições inúteis.
    const candidatos = nickCandidates(member);
    if (!candidatos.length) {
      summary.invalid += 1;
      continue;
    }

    // Tenta um nome de cada vez e para no primeiro que resolver. Só um "não
    // existe" justifica tentar o seguinte: conflito, ambiguidade ou rate limit
    // são respostas sobre a PESSOA, e insistir com outro nome só faria o bot
    // vincular a conta errada.
    let res = null;
    let semTempo = false;
    for (const rawNick of candidatos) {
      // Acabou o tempo da rodada: o resto fica para o próximo clique. Continuar
      // seria varrer com um token de interação já morto — trabalho feito que
      // ninguém veria.
      if (!noPrazo()) {
        semTempo = true;
        break;
      }
      summary.lookups += 1;
      if (summary.lookups % PROGRESS_EVERY === 0) await progresso();

      // Uma pessoa não pode custar a varredura inteira. Antes deste `catch`,
      // qualquer erro inesperado da API (foi um 300 de nick ambíguo que apareceu
      // na prática) subia até o handler do botão: a rodada morria no meio, sem
      // resumo e sem auditoria, e clicar de novo parava exatamente no mesmo nick.
      try {
        res = await performLink({
          client: guild.client,
          guildId: guild.id,
          targetDiscordId: member.id,
          targetMember: member,
          rawNick,
          actorId,
          force: false,
          silent: true,
        });
      } catch (e) {
        log.warn(`Registro em massa: falhei em ${rawNick} (${member.id}):`, e?.message ?? e);
        res = { ok: false, code: 'failed' };
        break;
      }
      if (res.ok || res.code !== 'not_found') break;
    }

    if (semTempo) {
      summary.timedOut = true;
      summary.remaining += 1;
      continue;
    }

    if (res.ok) {
      summary.registered += 1;
      summary.byKind[res.kind] = (summary.byKind[res.kind] ?? 0) + 1;
    } else if (res.code === 'api_unavailable') {
      // A janela fechou. Continuar é gastar 15 minutos de interação para colher
      // "não encontrei" de gente que existe — melhor parar e dizer isso.
      summary.rateLimited = true;
      summary.remaining += 1;
      break;
    } else if (res.code === 'not_found') {
      summary.notFound += 1;
    } else if (res.code === 'invalid_nick') {
      summary.invalid += 1;
    } else if (res.code === 'conflict') {
      summary.conflicts += 1;
    } else if (res.code === 'ambiguous') {
      summary.ambiguous += 1;
    } else {
      summary.failed += 1;
    }
  }

  // ── Fase B: quem JÁ tem vínculo ────────────────────────────────────────────
  //
  // O roster vem primeiro porque é grátis: quem está na nossa guilda, numa
  // aliada ou numa proibida já teve o nome atual baixado pelo retrato. Sobra
  // consulta só para o neutro, que não aparece em roster nenhum e por isso é o
  // único que ninguém mais atualiza.
  for (const l of linked) {
    if (!l.uuid) continue;
    let atual = canonicalByUuid.get(l.uuid) ?? null;

    if (!atual) {
      if (!noPrazo()) {
        summary.timedOut = true;
        summary.remaining += 1;
        continue;
      }
      summary.lookups += 1;
      if (summary.lookups % PROGRESS_EVERY === 0) await progresso();
      try {
        // Pelo UUID, que é imutável: perguntar pelo nick antigo acharia a conta
        // errada se outra pessoa tiver adotado aquele nome.
        const player = await wynn.player(l.uuid);
        atual = player?.username ?? null;
        // A consulta já veio: a guilda de quem não está em roster nenhum sai
        // de graça, e é a TAG que o apelido dela vai carregar.
        if (player) {
          await collections.members().updateOne(
            { uuid: l.uuid },
            { $set: { guildTag: nickTagOf(player), guildTagCheckedAt: new Date() } },
          );
        }
      } catch (e) {
        if (isRateLimited(e)) {
          summary.rateLimited = true;
          summary.remaining += 1;
          break;
        }
        log.warn(`Revalidação: falhei no uuid ${l.uuid}:`, e?.message ?? e);
        summary.failed += 1;
        continue;
      }
    }

    summary.revalidated += 1;
    if (!atual || atual === l.username) continue;

    // Trocou de nick no jogo. Só o banco é atualizado aqui; o apelido no Discord
    // sai da passada de cargos/apelidos, que já sabe montar a TAG na frente.
    const anterior = l.username; // antes do update: o driver pode devolver o mesmo objeto
    await collections.members().updateOne({ uuid: l.uuid }, { $set: { username: atual } });
    summary.renamed += 1;
    if (summary.renames.length < 10) summary.renames.push(`${anterior} → ${atual}`);
  }

  return summary;
}

export function panelPayload() {
  return {
    embeds: [
      {
        title: '📋 Registro — Wynn Brasil [WnBR]',
        color: 0x3498db,
        description:
`Para ter acesso ao servidor, vincule sua conta do WynnCraft ao seu Discord.

**Como funciona**
> **1.** Clique no botão **Verificar minha conta** abaixo.
> **2.** Digite o seu nick do WynnCraft na janela que abrir.
> **3.** O bot consulta a API oficial e te entrega o cargo certo.

**Qual cargo você recebe**
> 🟢 Está na **Wynn Brasil** → cargo de membro, acesso completo.
> ⚪ Não está na guilda → cargo de comunidade. Depois é só clicar em **Enviar candidatura** em <#${RECRUIT_CHANNEL}>.

**O que o bot passa a rastrear**
> Seu apelido no Discord vira **[TAG] Nick**, com a TAG da sua guilda, e se atualiza sozinho se você trocar de nome ou de guilda no jogo.
> Guild XP, guerras, guild raids e objetivos semanais viram **pontos de contribuição**, que definem a fila de Tomes e a sua margem de inatividade. O botão **Meus pontos**, em <#${STATUS_CHANNEL}>, mostra os seus.

🇬🇧 **English** — Click **Verificar minha conta** below and type your WynnCraft username. The bot checks the official API and gives you the right role: guild member, ally, or community. Your Discord nickname becomes **[TAG] Name**, with your guild's tag, and is kept in sync. The bot replies in English if your Discord is set to English.

-# Só você enxerga a resposta da verificação. Este canal não aceita mensagens.`,
        footer: { text: 'Dados verificados na API oficial do Wynncraft' },
      },
    ],
    components: [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(BUTTON_ID)
          .setLabel('Verificar minha conta')
          .setEmoji('✅')
          .setStyle(ButtonStyle.Success),
      ),
    ],
  };
}

export function nickModal(interaction = null) {
  return new ModalBuilder()
    .setCustomId(MODAL_ID)
    .setTitle(pick(interaction, { pt: 'Verificação de conta', en: 'Account verification' }))
    .addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId(NICK_FIELD)
          .setLabel(pick(interaction, { pt: 'Seu nick no WynnCraft', en: 'Your WynnCraft username' }))
          .setPlaceholder(pick(interaction, { pt: 'Ex.: B_Attomic', en: 'e.g. B_Attomic' }))
          .setStyle(TextInputStyle.Short)
          .setMinLength(1)
          .setMaxLength(20)
          .setRequired(true),
      ),
    );
}

export async function ensureRegistrationPanel(client, guildDiscordId) {
  const cfg = await getConfig(guildDiscordId);
  return ensurePanel(client, cfg.channels?.registration, PANEL_STATE_ID, brandWithLogo(panelPayload()), 'registro', [logoAttachment()]);
}

// Garante o painel fixo do registro. Roda periodicamente e logo após /config.
//
// A black-list NÃO recebe painel: qualquer texto ali entregaria que existe uma
// regra automática contra a GsW. O canal fica mudo de propósito.
export async function ensurePanels(client, guildDiscordId) {
  const cfg = await getConfig(guildDiscordId);
  await ensurePanel(client, cfg.channels?.registration, PANEL_STATE_ID, brandWithLogo(panelPayload()), 'registro', [logoAttachment()]);
}

// O canal de registro guarda só a mensagem do painel. Qualquer outra coisa
// postada ali é removida.
export function attachRegistrationGuard(client) {
  client.on('messageCreate', async (message) => {
    if (!message.guildId) return;

    // Nunca apagamos o que nós mesmos postamos. O painel chega aqui pelo evento
    // ANTES de ensurePanel gravar o messageId, então checar o estado salvo faria
    // o guardião apagar o painel recém-criado — e o ciclo se repetiria sem fim.
    if (message.author?.id === client.user?.id) return;

    try {
      const cfg = await getConfig(message.guildId);
      if (message.channelId !== cfg.channels?.registration) return;
      await message.delete().catch(() => {});
    } catch (e) {
      log.error('Falha ao limpar o canal de registro:', e);
    }
  });
}
