"""Filtro local da data da viagem; não consulta nenhum serviço."""
import json
from datetime import date
import os
from pathlib import Path

VAR_CALENDARIO = "CALENDARIO_ACADEMICO"
ARQUIVO_CALENDARIO = Path(__file__).with_name("calendario_academico.json")

def carregar_calendario():
    if VAR_CALENDARIO in os.environ:
        return os.environ[VAR_CALENDARIO]
    try:
        return ARQUIVO_CALENDARIO.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as erro:
        raise ValueError("Não foi possível ler calendario_academico.json.") from erro


def data_iso(valor):
    if not isinstance(valor, str):
        raise ValueError("Data deve estar em AAAA-MM-DD.")
    parsed = date.fromisoformat(valor)
    if parsed.isoformat() != valor:
        raise ValueError("Data deve estar em AAAA-MM-DD.")
    return parsed

def ler_calendario(raw):
    if not raw or not raw.strip():
        raise ValueError(f"{VAR_CALENDARIO} não configurado.")
    try:
        cfg = json.loads(raw)
    except json.JSONDecodeError as erro:
        raise ValueError(f"{VAR_CALENDARIO} não é JSON válido.") from erro
    if not isinstance(cfg, dict) or set(cfg) != {"periodos", "sem_aula"}:
        raise ValueError("Informe somente periodos e sem_aula.")
    if not isinstance(cfg["periodos"], list) or not cfg["periodos"]:
        raise ValueError("Informe pelo menos um período letivo.")
    if not isinstance(cfg["sem_aula"], list):
        raise ValueError("sem_aula deve ser uma lista de datas.")
    periodos = []
    for item in cfg["periodos"]:
        if not isinstance(item, dict) or set(item) != {"inicio", "fim"}:
            raise ValueError("Cada período precisa de inicio e fim.")
        inicio, fim = data_iso(item["inicio"]), data_iso(item["fim"])
        if inicio > fim:
            raise ValueError("Período letivo com início posterior ao fim.")
        periodos.append((inicio, fim))
    sem_aula = {data_iso(d) for d in cfg["sem_aula"]}
    return periodos, sem_aula

def pode_reservar(data_viagem, raw):
    """Falha de configuração bloqueia reservas, inclusive manuais no workflow."""
    periodos, sem_aula = ler_calendario(raw)
    dia = data_iso(data_viagem)
    if dia.weekday() >= 5:
        return False, "fim de semana (sem janela configurada)"
    if dia in sem_aula:
        return False, "dia sem aula no calendário acadêmico"
    if not any(inicio <= dia <= fim for inicio, fim in periodos):
        return False, "fora dos períodos letivos configurados"
    return True, "dia letivo"
