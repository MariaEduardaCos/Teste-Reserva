
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const env = {
  RESERVA_NOME: "Aluno Teste", TELEGRAM_CHAT_ID: "123456",
  TELEGRAM_BOT_TOKEN: "fake", TELEGRAM_WEBHOOK_SECRET: "fake-secret",
  SUPABASE_URL: "https://example.invalid", SUPABASE_PUBLISHABLE_KEY: "fake",
};
const chat = { id: 123456, type: "private" };
const from = { id: 123456 };
const date = "2026-11-27";
const now = new Date("2026-11-27T15:00:00Z");
const row = { onibus: 1, poltrona: 11, codigo_reserva: "MU-ABC12345",
  data_viagem: date, instituicao: "UniRV", tipo_transporte: "onibus" };
const swapRpc = "remanejar_minha_reserva_unirv";
const callback = data => ({ callback_query: { id: "click", from, message: { chat }, data } });
const message = text => ({ message: { chat, from, text } });

function stub(t) {
  t.mock.timers.enable({ apis: ["Date"], now });
  const state = { rows: [row], occupied: [], result: [{ sucesso: true }], calls: [], updateReservation: false };
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const method = String(url).split("/").at(-1);
    const payload = JSON.parse(opts.body);
    state.calls.push({ method, payload });
    if (method === "consultar_reservas_por_nome_data_v2") return Response.json(state.rows);
    if (method === "consultar_poltronas_detalhadas") return Response.json(state.occupied);
    if (method === swapRpc) {
      if (state.updateReservation) state.rows = [{ ...row, onibus: payload.p_novo_onibus, poltrona: payload.p_nova_poltrona }];
      return Response.json(state.result);
    }
    assert.ok(method === "sendMessage" || method === "answerCallbackQuery", method);
    return Response.json({ ok: true });
  });
  return state;
}

async function send(update) {
  const response = await worker.fetch(new Request("https://worker.example", {
    method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": env.TELEGRAM_WEBHOOK_SECRET },
    body: JSON.stringify(update),
  }), env);
  assert.equal(response.status, 200);
}

const swaps = state => state.calls.filter(x => x.method === swapRpc);
const notices = state => state.calls.filter(x => x.method === "sendMessage").map(x => x.payload);
async function propose(state, text = "/remanejar 2 13") {
  await send(message(text));
  const aviso = notices(state).at(-1);
  const token = aviso?.reply_markup?.inline_keyboard[0][0].callback_data;
  assert.ok(token, "expected confirmation button");
  assert.ok(Buffer.byteLength(token) <= 64);
  assert.equal(swaps(state).length, 0);
  return token;
}

test("cross-bus move is only requested after confirmation, never via cancel/new booking", async t => {
  const state = stub(t);
  state.updateReservation = true;
  const token = await propose(state);
  assert.equal(state.calls.find(x => x.method === "consultar_poltronas_detalhadas").payload.p_onibus, 2);
  assert.match(notices(state).at(-1).text, /De: ônibus 1, poltrona 11\nPara: ônibus 2, poltrona 13/);
  await send(callback(token));
  await send(callback(token));
  assert.deepEqual(swaps(state).map(x => x.payload), [{
    p_codigo_reserva: row.codigo_reserva, p_tipo_transporte: "onibus",
    p_novo_onibus: 2, p_nova_poltrona: 13,
  }]);
  assert.ok(!state.calls.some(x => /cancelar|fazer_reserva/.test(x.method)));
  assert.ok(notices(state).some(x => /Troca confirmada.*13 no ônibus 2/.test(x.text)));
});

test("seat-only request retains bus, while same seat on another bus is allowed", async t => {
  const state = stub(t);
  await send(callback(await propose(state, "/remanejar 13")));
  assert.equal(swaps(state)[0].payload.p_novo_onibus, 1);
  state.calls.length = 0;
  await send(callback(await propose(state, "/remanejar 2 11")));
  assert.equal(swaps(state)[0].payload.p_nova_poltrona, 11);
  assert.equal(swaps(state)[0].payload.p_novo_onibus, 2);
});

test("occupied destination on confirmation preserves existing reservation", async t => {
  const state = stub(t);
  const token = await propose(state);
  state.occupied = [{ poltrona: 13, nome: "Outra pessoa" }];
  await send(callback(token));
  assert.equal(swaps(state).length, 0);
  assert.match(notices(state).at(-1).text, /não está mais livre/);
  assert.doesNotMatch(notices(state).at(-1).text, /Outra pessoa/);
});

test("outside window, expired, declined and unauthorized never submit change", async t => {
  const state = stub(t);
  const token = await propose(state);
  await send(callback("swap-no"));
  const denied = callback(token);
  denied.callback_query.from = { id: 999 };
  const before = state.calls.length;
  await send(denied);
  assert.equal(state.calls.length, before);
  t.mock.timers.tick(301_000);
  await send(callback(token));
  assert.match(notices(state).at(-1).text, /expirou/);
  t.mock.timers.setTime(Date.parse("2026-11-27T20:00:00Z"));
  const callsBeforeClosedCommand = state.calls.length;
  await send(message("/remanejar 13"));
  assert.equal(state.calls.length, callsBeforeClosedCommand + 1);
  assert.match(notices(state).at(-1).text, /fechado/);
  assert.equal(swaps(state).length, 0);
});

test("invalid bus and invalid seat make no reservation service calls", async t => {
  const state = stub(t);
  for (const input of ["/remanejar 4 13", "/remanejar 0", "/remanejar 49", "/remanejar 2 3 4"]) {
    await send(message(input));
  }
  assert.ok(state.calls.every(x => x.method === "sendMessage"));
});

test("native rejection reports no success and never tries cancellation", async t => {
  const state = stub(t);
  const token = await propose(state);
  state.result = [{ sucesso: false }];
  await send(callback(token));
  assert.equal(swaps(state).length, 1);
  assert.match(notices(state).at(-1).text, /recusou/);
  assert.ok(!state.calls.some(x => /cancelar|fazer_reserva/.test(x.method)));
});

test("after 22h Brasília the command only uses tomorrow's travel date", async t => {
  const state = stub(t);
  t.mock.timers.setTime(Date.parse("2026-11-28T01:00:00Z"));
  await send(message("/remanejar 13"));
  assert.equal(state.calls[0].payload.p_data, "2026-11-28");
  assert.equal(swaps(state).length, 0);
});

test("buttons guide the entire flow without typing after entry", async t => {
  const state = stub(t);
  state.occupied = [{ poltrona: 13, nome: "Outra pessoa" }, { poltrona: 4 }];
  await send(message("/start"));
  const start = notices(state).at(-1).reply_markup.inline_keyboard[0][0];
  assert.match(start.text, /Remanejar/);
  await send(callback(start.callback_data));
  const buses = notices(state).at(-1).reply_markup.inline_keyboard.flat();
  assert.deepEqual(buses.map(x => x.callback_data), [1, 2, 3].map(n => "swap-bus:" + date + ":" + n));
  await send(callback(buses[1].callback_data));
  const seats = notices(state).at(-1).reply_markup.inline_keyboard.flat();
  assert.equal(seats.length, 47);
  assert.ok(seats.every(x => Buffer.byteLength(x.callback_data) <= 64));
  assert.ok(!seats.some(x => x.text === "13" || x.text === "4"));
  assert.ok(!JSON.stringify(seats).includes("Outra pessoa"));
  await send(callback(seats.find(x => x.text === "15").callback_data));
  const confirmation = notices(state).at(-1);
  assert.match(confirmation.text, /Para: ônibus 2, poltrona 15/);
  assert.equal(swaps(state).length, 0);
  await send(callback(confirmation.reply_markup.inline_keyboard[0][0].callback_data));
  assert.equal(swaps(state).length, 1);
  assert.equal(swaps(state)[0].payload.p_nova_poltrona, 15);
});

test("same-bus list hides current seat; unavailable bus allows returning to bus menu", async t => {
  const state = stub(t);
  await send(message("/remanejar"));
  assert.match(notices(state).at(-1).text, /Escolha o ônibus/);
  await send(callback("swap-bus:" + date + ":1"));
  assert.ok(!notices(state).at(-1).reply_markup.inline_keyboard.flat().some(x => x.text === "11"));
  state.occupied = Array.from({ length: 48 }, (_, i) => ({ poltrona: i + 1 }));
  await send(callback("swap-bus:" + date + ":2"));
  const notice = notices(state).at(-1);
  assert.match(notice.text, /Nenhuma outra poltrona livre/);
  await send(callback(notice.reply_markup.inline_keyboard[0][0].callback_data));
  assert.match(notices(state).at(-1).text, /Escolha o ônibus/);
  assert.equal(swaps(state).length, 0);
});

test("receipt button keeps the travel date; an old button cannot select another trip", async t => {
  const state = stub(t);
  await send(message("/reserva " + date));
  const button = notices(state).at(-1).reply_markup.inline_keyboard.flat().find(x => /Remanejar/.test(x.text));
  assert.equal(button.callback_data, "swap-open:" + date);
  t.mock.timers.setTime(Date.parse("2026-11-28T15:00:00Z"));
  const previous = state.calls.length;
  await send(callback(button.callback_data));
  await send(callback("swap-seat:" + date + ":2:13"));
  assert.ok(state.calls.slice(previous).every(x => x.method === "sendMessage" || x.method === "answerCallbackQuery"));
  assert.match(notices(state).at(-1).text, /não pode mais ser remanejada/);
  assert.equal(swaps(state).length, 0);
});
