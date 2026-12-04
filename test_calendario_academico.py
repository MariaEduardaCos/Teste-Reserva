import json
import os
import unittest
from unittest.mock import patch

import bot_teste_local as bot
from calendario_academico import ARQUIVO_CALENDARIO, pode_reservar
from datetime import date, timedelta

CAL = json.dumps({
    "periodos": [{"inicio": "2026-11-30", "fim": "2026-12-04"},
                 {"inicio": "2027-02-01", "fim": "2027-02-19"}],
    "sem_aula": ["2026-12-03"],
})

class CalendarioTest(unittest.TestCase):
    def test_dias_letivos_e_limites_inclusivos(self):
        for dia in ("2026-11-30", "2026-12-02", "2026-12-04", "2027-02-19"):
            with self.subTest(dia=dia):
                self.assertTrue(pode_reservar(dia, CAL)[0])

    def test_feriado_recesso_fora_da_vigencia_e_sabado(self):
        for dia in ("2026-12-03", "2026-12-07", "2027-02-20", "2028-02-01"):
            with self.subTest(dia=dia):
                self.assertFalse(pode_reservar(dia, CAL)[0])
        self.assertFalse(pode_reservar("2027-02-06", CAL)[0])

    def test_calendario_oficial(self):
        raw = ARQUIVO_CALENDARIO.read_text(encoding="utf-8")
        primeiro = date(2027, 2, 1)
        ultimo = date(2027, 6, 24)
        datas = (primeiro + timedelta(days=i) for i in range((ultimo - primeiro).days + 1))
        contagem = {}
        for dia in datas:
            if pode_reservar(dia.isoformat(), raw)[0]:
                contagem[dia.month] = contagem.get(dia.month, 0) + 1
        self.assertEqual(contagem, {2: 17, 3: 21, 4: 17, 5: 19, 6: 18})
        for dia in ("2026-12-11", "2027-02-01", "2027-06-24"):
            self.assertTrue(pode_reservar(dia, raw)[0])
        for dia in ("2026-12-14", "2027-01-29", "2027-06-25"):
            self.assertFalse(pode_reservar(dia, raw)[0])

    def test_configuracao_invalida(self):
        for conf in (None, "", "{", "[]", '{"periodos":[],"sem_aula":[]}',
                     '{"periodos":[{"inicio":"2027-02-06","fim":"2027-02-03"}],"sem_aula":[]}'):
            with self.subTest(conf=conf), self.assertRaises(ValueError):
                pode_reservar("2026-12-04", conf)

    def test_bloqueia_data_da_viagem_antes_de_verificar_onibus_ou_reserva(self):
        ag = {"deve_rodar": True, "data_viagem": "2026-12-03"}
        with patch.dict(os.environ, {"CALENDARIO_ACADEMICO": CAL}), \
             patch.object(bot, "verificar_agenda_automacao", return_value=ag), \
             patch.object(bot, "obter_onibus_para_data") as onibus, \
             patch.object(bot, "consultar_reserva_existente") as rede:
            self.assertFalse(bot.executar_bot_nova_regra(forcar_execucao=True, exigir_calendario=True))
            onibus.assert_not_called()
            rede.assert_not_called()

    def test_dia_letivo_segue_para_consulta_sem_reservar_novamente(self):
        ag = {"deve_rodar": True, "data_viagem": "2026-12-04"}
        reserva = {"onibus": 2, "poltrona": 9, "codigo_reserva": "TESTE"}
        with patch.dict(os.environ, {"CALENDARIO_ACADEMICO": CAL}), \
             patch.object(bot, "verificar_agenda_automacao", return_value=ag), \
             patch.object(bot, "obter_onibus_para_data", return_value=(2, "teste")), \
             patch.object(bot, "consultar_reserva_existente", return_value=reserva) as consulta, \
             patch.object(bot, "registrar_e_notificar"), \
             patch.object(bot, "realizar_reserva") as reservar:
            self.assertTrue(bot.executar_bot_nova_regra(exigir_calendario=True))
            consulta.assert_called_once_with("2026-12-04")
            reservar.assert_not_called()

if __name__ == "__main__":
    unittest.main()
