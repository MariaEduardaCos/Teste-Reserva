/**
 * Telegram webhook for university reservation management.
 * Deploy as a Cloudflare Worker. Never deploy secrets in this source.
 *
 * Telegram secret_token validates the webhook source.
 * Allowed private chat ID prevents other Telegram users from using it.
 */
const CODE = /^MU-[A-Z0-9]{8}$/i;
const CONFIRM_SECONDS = 300;

function allowed(chat, user, env) {
  return chat && chat.type === "private" &&
    String(chat.id) === String(env.TELEGRAM_CHAT_ID) &&
    String(user?.id) === String(env.TELEGRAM_CHAT_ID);
}

async function telegram(env, method, payload) {
  const response = await fetch(
    "https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/" + method,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error("Telegram API failure");
  return result.result;
}

function keyboard(rows) {
  return { inline_keyboard: rows };
}

function normalize(code) {
  const value = String(code || "").trim().toUpperCase();
  return CODE.test(value) ? value : null;
}

function confirmButtons(code, timestamp) {
  return keyboard([
    [{ text: "✅ Sim, cancelar reserva", callback_data: "yes:" + code + ":" + timestamp }],
    [{ text: "↩️ Não, manter reserva", callback_data: "no" }],
  ]);
}

async function cancelInSupabase(env, code) {
  if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY) {
    throw new Error("Supabase is not configured");
  }
  // Only publishable/anon access is required: same existing RPC as the website.
  const url = env.SUPABASE_URL.replace(/\/$/, "") + "/rest/v1/rpc/cancelar_minha_reserva_por_codigo";
  const response = await fetch(url, {
    method: "POST",
    headers: {
      apikey: env.SUPABASE_PUBLISHABLE_KEY,
      "content-type": "application/json",
    },
    body: JSON.stringify({ p_codigo: code }),
  });
  if (!response.ok) throw new Error("Supabase RPC failed");
  const json = await response.json();
  const result = Array.isArray(json) ? json[0] : json;
  return result && result.sucesso === true ? { ok: true, details: result } :
    { ok: false, details: result };
}

async function reply(env, chatId, text, markup) {
  return telegram(env, "sendMessage", {
    chat_id: chatId,
    text,
    ...(markup ? { reply_markup: markup } : {}),
  });
}

async function consultarReserva(env, chatId, date) {
  if (!env.RESERVA_NOME || !env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY) {
    await reply(env, chatId, "Consulta ainda não configurada.");
    return;
  }
  try {
    const response = await fetch(env.SUPABASE_URL.replace(/\/$/, "") + "/rest/v1/rpc/consultar_reservas_por_nome_data_v2", {
      method: "POST",
      headers: { apikey: env.SUPABASE_PUBLISHABLE_KEY, "content-type": "application/json" },
      body: JSON.stringify({ p_nome: env.RESERVA_NOME, p_data: date }),
    });
    if (!response.ok) throw new Error("Consulta falhou");
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error("Resposta inesperada");
    if (!rows.length) {
      await reply(env, chatId, "Nenhuma reserva encontrada para " + date + ".");
      return;
    }
    for (const d of rows) {
      const code = normalize(d.codigo_reserva);
      await reply(env, chatId, "🚌 Reserva encontrada\nData: " + date +
        "\nÔnibus: " + (d.onibus ?? "não informado") +
        "\nPoltrona: " + (d.poltrona ?? "não informada") +
        "\nCódigo: " + (code || "não retornado"),
        code ? keyboard([[{ text: "❌ Solicitar cancelamento", callback_data: "cancel:" + code }], [botaoRemanejar(date)]]) : undefined);
    }
  } catch (_error) {
    await reply(env, chatId, "Não consegui consultar a reserva. Nenhuma nova reserva foi solicitada.");
  }
}


const ONIBUS_REMANEJAMENTO = { 1: "Dheimes (0542)", 2: "Adalberto (0519)", 3: "Edson (0507)" };
const REMANEJAMENTO_AJUDA = "Toque em Remanejar reserva, escolha o ônibus e uma poltrona livre e confirme a troca.";

function botaoRemanejar(data) {
  return { text: "🔄 Remanejar reserva", callback_data: data ? "swap-open:" + data : "swap-open" };
}

function menuOnibus(data, onibusAtual) {
  return keyboard([1, 2, 3].map(onibus => [{
    text: "Ônibus " + onibus + " · " + ONIBUS_REMANEJAMENTO[onibus] + (onibus === onibusAtual ? " (atual)" : ""),
    callback_data: "swap-bus:" + data + ":" + onibus,
  }]));
}

function dataRemanejavel(agora = new Date()) {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", hourCycle: "h23",
  });
  const p = Object.fromEntries(f.formatToParts(agora).map(x => [x.type, x.value]));
  const hora = Number(p.hour);
  if (hora >= 17 && hora < 22) return null;
  return new Date(Date.UTC(+p.year, +p.month - 1, +p.day + (hora >= 22 ? 1 : 0)))
    .toISOString().slice(0, 10);
}

function poltronaValida(n) {
  return Number.isInteger(n) && n >= 1 && n <= 48;
}

async function reservaRpc(env, nome, payload) {
  if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY) throw new Error("Reserva não configurada");
  const response = await fetch(env.SUPABASE_URL.replace(/\/$/, "") + "/rest/v1/rpc/" + nome, {
    method: "POST",
    headers: { apikey: env.SUPABASE_PUBLISHABLE_KEY, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error("Falha na operação");
  return response.json();
}

async function reservaElegivel(env, data) {
  if (!env.RESERVA_NOME) throw new Error("Consulta não configurada");
  const rows = await reservaRpc(env, "consultar_reservas_por_nome_data_v2", {
    p_nome: env.RESERVA_NOME, p_data: data,
  });
  if (!Array.isArray(rows)) throw new Error("Resposta inesperada");
  if (rows.length !== 1) return null;
  const r = rows[0];
  const codigo = normalize(r.codigo_reserva);
  const onibus = Number(r.onibus);
  const poltrona = Number(r.poltrona);
  const unirv = String(r.instituicao || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().includes("unirv");
  if (!unirv || r.data_viagem !== data || (r.tipo_transporte && r.tipo_transporte !== "onibus") ||
      !codigo || ![1, 2, 3].includes(onibus) || !poltronaValida(poltrona)) return null;
  return { codigo, onibus, poltrona };
}

async function listarPoltronasLivres(env, data, onibus) {
  const rows = await reservaRpc(env, "consultar_poltronas_detalhadas", { p_data: data, p_onibus: onibus });
  if (!Array.isArray(rows)) throw new Error("Resposta inesperada");
  const ocupadas = new Set(rows.map(r => Number(r.poltrona)));
  return Array.from({ length: 48 }, (_, i) => i + 1).filter(poltrona => !ocupadas.has(poltrona));
}

async function poltronaLivre(env, data, onibus, poltrona) {
  return (await listarPoltronasLivres(env, data, onibus)).includes(poltrona);
}

async function abrirMenuRemanejamento(env, chatId, { dataSolicitada, onibus } = {}) {
  const data = dataRemanejavel();
  if (!data) {
    await reply(env, chatId, "O remanejamento fica fechado das 17h às 21h59 (horário de Brasília).");
    return;
  }
  if (dataSolicitada && dataSolicitada !== data) {
    await reply(env, chatId, "Essa viagem não pode ser remanejada no horário atual.");
    return;
  }
  try {
    const r = await reservaElegivel(env, data);
    if (!r) {
      await reply(env, chatId, "Não encontrei uma única reserva UniRV elegível em ônibus para " + data + ".");
      return;
    }
    if (!onibus) {
      await reply(env, chatId, "🔄 Remanejamento de " + data +
        "\nSua reserva: ônibus " + r.onibus + ", poltrona " + r.poltrona +
        ".\nEscolha o ônibus de destino:", menuOnibus(data, r.onibus));
      return;
    }

    const livres = (await listarPoltronasLivres(env, data, onibus))
      .filter(p => onibus !== r.onibus || p !== r.poltrona);
    const linhas = [];
    for (let i = 0; i < livres.length; i += 6) {
      linhas.push(livres.slice(i, i + 6).map(poltrona => ({
        text: String(poltrona), callback_data: ["swap-seat", data, onibus, poltrona].join(":"),
      })));
    }
    linhas.push([{ text: "↩️ Escolher outro ônibus", callback_data: "swap-open:" + data }]);
    await reply(env, chatId, "Ônibus " + onibus + " · " + ONIBUS_REMANEJAMENTO[onibus] +
      (livres.length ? "\nToque em uma poltrona livre:" : "\nNenhuma outra poltrona livre agora."),
      keyboard(linhas));
  } catch (_error) {
    await reply(env, chatId, "Não consegui listar as opções de remanejamento agora. Tente novamente.");
  }
}

async function proporRemanejamento(env, chatId, destino, novoOnibus, dataSolicitada) {
  const data = dataRemanejavel();
  if (!data) {
    await reply(env, chatId, "O remanejamento fica fechado das 17h às 21h59 (horário de Brasília).");
    return;
  }
  if (dataSolicitada && dataSolicitada !== data) {
    await reply(env, chatId, "Essa viagem não pode mais ser remanejada pelo menu anterior.");
    return;
  }
  try {
    const r = await reservaElegivel(env, data);
    if (!r) {
      await reply(env, chatId, "Não encontrei uma única reserva UniRV elegível em ônibus para " + data + ".");
      return;
    }
    const onibusDestino = novoOnibus ?? r.onibus;
    const mesmoLugar = onibusDestino === r.onibus && destino === r.poltrona;
    if (mesmoLugar || !(await poltronaLivre(env, data, onibusDestino, destino))) {
      await reply(env, chatId, mesmoLugar ? "Essa já é a sua poltrona." : "Essa poltrona não está livre no ônibus de destino.");
      return;
    }
    const timestamp = Math.floor(Date.now() / 1000);
    await reply(env, chatId,
      "Confirma o remanejamento em " + data + "?\nDe: ônibus " + r.onibus + ", poltrona " + r.poltrona + "\nPara: ônibus " + onibusDestino + ", poltrona " + destino,
      keyboard([
        [{ text: "✅ Confirmar troca", callback_data: ["swap", r.codigo, data, r.onibus, r.poltrona, onibusDestino, destino, timestamp].join(":") }],
        [{ text: "Manter minha poltrona", callback_data: "swap-no" }],
      ]));
  } catch (_error) {
    await reply(env, chatId, "Não consegui verificar a reserva ou a disponibilidade. Nenhuma troca foi solicitada.");
  }
}

async function confirmarRemanejamento(env, chatId, callbackData) {
  const parts = callbackData.split(":");
  const [, code, data, bus, oldSeat, newBus, newSeat, issued] = parts;
  const onibus = Number(bus), anterior = Number(oldSeat), onibusDestino = Number(newBus),
    destino = Number(newSeat), timestamp = Number(issued);
  const now = Math.floor(Date.now() / 1000);
  if (parts.length !== 8 || normalize(code) !== code ||
      ![1, 2, 3].includes(onibus) || ![1, 2, 3].includes(onibusDestino) ||
      !poltronaValida(anterior) || !poltronaValida(destino) || (onibus === onibusDestino && anterior === destino) ||
      !Number.isSafeInteger(timestamp) || timestamp > now + 10 || now - timestamp > CONFIRM_SECONDS ||
      data !== dataRemanejavel()) {
    await reply(env, chatId, "A confirmação expirou ou está fora do horário. " + REMANEJAMENTO_AJUDA);
    return;
  }
  let aviso;
  let solicitada = false;
  try {
    const r = await reservaElegivel(env, data);
    if (!r || r.codigo !== code || r.onibus !== onibus || r.poltrona !== anterior) {
      aviso = "A reserva não está mais como na confirmação. Consulte /reserva antes de pedir outra troca.";
    } else if (!(await poltronaLivre(env, data, onibusDestino, destino))) {
      aviso = "A nova poltrona não está mais livre. Nenhuma troca foi solicitada pelo bot.";
    } else if (data !== dataRemanejavel()) {
      aviso = "O horário do remanejamento mudou. Nenhuma troca foi solicitada pelo bot.";
    } else {
      solicitada = true;
      const json = await reservaRpc(env, "remanejar_minha_reserva_unirv", {
        p_codigo_reserva: code, p_tipo_transporte: "onibus", p_novo_onibus: onibusDestino, p_nova_poltrona: destino,
      });
      const resultado = Array.isArray(json) ? json[0] : json;
      if (resultado?.sucesso === true) {
        aviso = "✅ Troca confirmada para a poltrona " + destino + " no ônibus " + onibusDestino + ", em " + data + ".";
      } else if (resultado?.sucesso === false) {
        aviso = "O sistema recusou a troca. Consulte /reserva " + data + " para conferir a poltrona atual.";
      } else {
        throw new Error("Resposta de remanejamento não reconhecida");
      }
    }
  } catch (_error) {
    aviso = solicitada
      ? "Não consegui confirmar o resultado da troca. Consulte /reserva " + data + " antes de tentar novamente."
      : "Não consegui verificar a disponibilidade. Nenhuma troca foi solicitada pelo bot.";
  }
  // Don't retry a submitted swap if only the Telegram reply fails.
  try { await reply(env, chatId, aviso); } catch (_error) {}
}

async function handleMessage(env, message) {
  if (!allowed(message.chat, message.from, env)) return;
  const chatId = message.chat.id;
  const text = String(message.text || "").trim();
  if (/^\/(start|ajuda|help)(?:@\w+)?$/i.test(text)) {
    await reply(env, chatId,
      "🚌 Bot de reservas\n\nUse /reserva para consultar amanhã ou /reserva AAAA-MM-DD para outra data.\n\nApós cada nova reserva, use o botão ❌ Solicitar cancelamento para iniciar o processo.\n\nTambém pode enviar /cancelar MU-XXXXXXXX, substituindo pelo seu código.\n\nO cancelamento só ocorre depois de uma segunda confirmação.\n\n" + REMANEJAMENTO_AJUDA, keyboard([[botaoRemanejar()]]));
    return;
  }
  const remanejar = text.match(/^\/remanejar(?:@\w+)?(?:\s+(.+))?$/i);
  if (remanejar) {
    if (!remanejar[1]) {
      await abrirMenuRemanejamento(env, chatId);
      return;
    }
    const args = (remanejar[1] || "").split(/\s+/);
    const onibus = args.length === 2 ? Number(args[0]) : null;
    const seat = args.at(-1);
    const destino = Number(seat);
    if (args.length > 2 || (onibus !== null && !/^[1-3]$/.test(args[0])) ||
        !/^\d{1,2}$/.test(seat) || !poltronaValida(destino)) {
      await reply(env, chatId, REMANEJAMENTO_AJUDA + " As poltronas vão de 1 a 48.");
      return;
    }
    await proporRemanejamento(env, chatId, destino, onibus);
    return;
  }
  const consulta = text.match(/^\/reserva(?:@\w+)?(?:\s+(\d{4}-\d{2}-\d{2}))?$/i);
  if (consulta) {
    const hoje = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
    const partes = Object.fromEntries(hoje.map(p => [p.type, p.value]));
    const amanha = new Date(Date.UTC(Number(partes.year), Number(partes.month) - 1, Number(partes.day) + 1)).toISOString().slice(0, 10);
    const date = consulta[1] || amanha;
    const parsed = new Date(date + "T00:00:00Z");
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
      await reply(env, chatId, "Data inválida. Use /reserva AAAA-MM-DD.");
      return;
    }
    await consultarReserva(env, chatId, date);
    return;
  }
  const match = text.match(/^\/cancelar(?:@\w+)?\s+(\S+)$/i);
  if (match) {
    const code = normalize(match[1]);
    if (!code) {
      await reply(env, chatId, "Código inválido. Use /cancelar MU-XXXXXXXX.");
      return;
    }
    const timestamp = Math.floor(Date.now() / 1000);
    await reply(env, chatId, "⚠️ Tem certeza que deseja cancelar a reserva " + code +
      "? Essa ação não pode ser desfeita pelo bot.",
      confirmButtons(code, timestamp));
  } else if (/^\/cancelar(?:@\w+)?$/i.test(text)) {
    await reply(env, chatId, "Para cancelar, use o botão da mensagem de reserva ou envie /cancelar MU-XXXXXXXX.");
  }
}

async function handleCallback(env, callback) {
  const msg = callback.message;
  if (!msg || !allowed(msg.chat, callback.from, env)) return;
  const chatId = msg.chat.id;
  const data = String(callback.data || "");
  // Always acknowledge callback; Telegram UI won't spin forever.
  await telegram(env, "answerCallbackQuery", { callback_query_id: callback.id });
  const abrir = data.match(/^swap-open(?::(\d{4}-\d{2}-\d{2}))?$/);
  if (abrir) {
    await abrirMenuRemanejamento(env, chatId, { dataSolicitada: abrir[1] });
    return;
  }
  const escolherOnibus = data.match(/^swap-bus:(\d{4}-\d{2}-\d{2}):([1-3])$/);
  if (escolherOnibus) {
    await abrirMenuRemanejamento(env, chatId, { dataSolicitada: escolherOnibus[1], onibus: Number(escolherOnibus[2]) });
    return;
  }
  const escolherPoltrona = data.match(/^swap-seat:(\d{4}-\d{2}-\d{2}):([1-3]):(\d{1,2})$/);
  if (escolherPoltrona && poltronaValida(Number(escolherPoltrona[3]))) {
    await proporRemanejamento(env, chatId, Number(escolherPoltrona[3]), Number(escolherPoltrona[2]), escolherPoltrona[1]);
    return;
  }
  if (data === "swap-no") {
    await reply(env, chatId, "Nenhuma troca foi solicitada.");
    return;
  }
  if (data.startsWith("swap:")) {
    await confirmarRemanejamento(env, chatId, data);
    return;
  }
  if (data === "no") {
    await reply(env, chatId, "✅ Cancelamento interrompido. Sua reserva foi mantida.");
    return;
  }
  if (data.startsWith("cancel:")) {
    const code = normalize(data.slice("cancel:".length));
    if (!code) return;
    const timestamp = Math.floor(Date.now() / 1000);
    await reply(env, chatId, "⚠️ Confirma o cancelamento da reserva " + code + "?",
      confirmButtons(code, timestamp));
    return;
  }
  if (data.startsWith("yes:")) {
    const parts = data.split(":");
    const code = normalize(parts[1]);
    const timestamp = Number(parts[2]);
    const now = Math.floor(Date.now() / 1000);
    if (parts.length !== 3 || !code || !Number.isSafeInteger(timestamp) ||
      timestamp > now + 10 || now - timestamp > CONFIRM_SECONDS) {
      await reply(env, chatId, "⏳ Confirmação expirada ou inválida. Solicite o cancelamento novamente.");
      return;
    }
    try {
      const response = await cancelInSupabase(env, code);
      if (response.ok) {
        const d = response.details;
        await reply(env, chatId,
          "✅ Reserva cancelada no sistema.\nData: " + (d.data_viagem || "não informada") +
          "\nÔnibus: " + (d.onibus ?? "não informado") +
          "\nPoltrona: " + (d.poltrona ?? "não informada"));
      } else {
        await reply(env, chatId,
          "❌ O sistema não confirmou o cancelamento. Confira a reserva no site antes de tentar novamente.");
      }
    } catch (_error) {
      await reply(env, chatId,
        "⚠️ Não consegui confirmar o cancelamento no Supabase. Consulte sua reserva no site; não considere cancelada.");
    }
  }
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST") return new Response("Not Found", { status: 404 });
    if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID || !env.TELEGRAM_WEBHOOK_SECRET) {
      return new Response("Not configured", { status: 503 });
    }
    const receivedSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
    if (!receivedSecret || receivedSecret !== env.TELEGRAM_WEBHOOK_SECRET) {
      return new Response("Forbidden", { status: 403 });
    }
    try {
      const update = await request.json();
      if (update.callback_query) {
        await handleCallback(env, update.callback_query);
      } else if (update.message) {
        await handleMessage(env, update.message);
      }
      return new Response("OK");
    } catch (_error) {
      // Telegram may retry 5xx; the RPC itself is expected to reject repeat cancellations.
      return new Response("Temporary error", { status: 503 });
    }
  },
};
