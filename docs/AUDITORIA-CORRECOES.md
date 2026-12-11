# Correcções da auditoria

- A conciliação do painel distingue a estimativa interna da confirmação bancária. A acção de liquidação visual foi removida.
- Novas comissões são calculadas a 1,5% e arredondadas ao cêntimo. Registos históricos preservam o valor gravado. O modelo de carteira desta versão continua a creditar o bruto ao motorista, pelo que a comissão registada permanece por cobrar.
- O histórico administrativo percorre páginas ordenadas por identificador e fixa o identificador superior da consulta. As exportações cobrem os dados carregados e ficam indisponíveis quando a leitura falha.
- Receita por rota usa os pagamentos de viagens associados à respectiva rota. Os pagamentos avulsos por QR ou matrícula sem viagem associada não entram nesta estatística.
- Login com limites por conta e origem. A configuração inicial de PIN só com telefone foi desactivada.
- Carregamentos e transferências suportam o cabeçalho `Idempotency-Key` de 16 a 128 caracteres alfanuméricos, sublinhados ou hífen. Clientes legados que omitem o cabeçalho continuam a executar um movimento por chamada. Novos clientes devem guardar e reenviar a mesma chave após resposta perdida.
- A comissão é omitida no relatório do motorista e redigida na resposta da consulta à API para o perfil motorista.

A execução de créditos bancários em tempo real e a reconciliação externa dependem de integração com o banco comercial. A configuração de MFA administrativa, o ensaio em telemóveis reais e o restauro de uma cópia de segurança seguem como verificações separadas.
