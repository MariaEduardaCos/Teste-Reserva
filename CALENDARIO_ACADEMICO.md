# Calendário acadêmico das reservas automáticas

O arquivo `calendario_academico.json` usa o [calendário oficial da UniRV, Campus Rio Verde](https://unirv.edu.br/paginas.php?id=186). Inclui a última semana letiva de 2026/2 e o 1º semestre de 2027 (1º de fevereiro a 24 de junho), com os recessos e feriados do campus. Não contém dados pessoais.

- Para atualizar o semestre, edite `periodos` (limites inclusivos) e `sem_aula` (feriados, recessos curtos e outras datas sem aula).
- A decisão usa a **data da viagem** no horário de Brasília, não a data do disparo. Sábados e domingos ficam bloqueados porque o agendamento atual não tem janela de viagem nesses dias.
- O GitHub pode iniciar a Action nos horários já programados, mas em dias não letivos o bot sai antes de consultar o sistema ou tentar reservar. Um calendário ausente ou inválido também bloqueia reservas. O modo manual `forcar` não ignora o calendário.
- Um ambiente local pode fornecer outro JSON pela variável `CALENDARIO_ACADEMICO`; a Action usa o arquivo versionado.
- Testes locais sem banco ou Telegram: `python -m unittest -v test_calendario_academico`.
