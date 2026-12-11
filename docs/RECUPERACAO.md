# Recuperação de contas

A recuperação destina-se a motoristas e passageiros. O número de utilizador, a carteira e o histórico continuam associados à mesma conta.

## Códigos guardados

Em **Perfil → Códigos de recuperação**, o titular confirma o PIN actual e recebe cinco códigos de uso único. Cada emissão substitui os códigos anteriores. O segredo é mostrado uma vez. A base de dados guarda apenas um resumo criptográfico.

Em **Esqueci o PIN**, o titular indica o número e um código, escolhe o novo PIN e volta a entrar. A utilização do código e a invalidação das sessões anteriores são feitas na mesma transacção de base de dados.

## Pedido assistido

1. O titular selecciona **Pedir ajuda à Administração** e guarda a referência.
2. Em **Recuperação de contas**, o administrador localiza a conta nos registos e verifica a titularidade por um meio independente do contacto indicado. Tem de confirmar também um canal seguro de entrega e registar o fundamento.
3. Se faltarem provas, regista **Pedir elementos** e faz o contacto pelo canal de apoio. O painel regista a decisão e não envia a mensagem.
4. Ao aprovar, o painel mostra uma vez um código válido durante 30 minutos. Entregue-o exclusivamente pelo canal verificado. Se perder o código ou este expirar, abra outro pedido e volte a verificar a titularidade.
5. O titular usa o código em **Esqueci o PIN**. Se o pedido for por perda do número antigo, introduz o novo número. Nesse caso a troca de número, PIN e invalidação de sessões ocorre apenas na utilização bem-sucedida do código.

O pedido público devolve uma referência independentemente da existência da conta. O painel regista cada decisão, o administrador responsável, a data e o fundamento. Evite guardar PINs, códigos ou números de documentos nas notas.

A rotina de publicação aplica a coluna de versão da sessão e as tabelas de recuperação pelo fluxo de esquema já existente. As sessões anteriores à introdução da coluna são tratadas como versão zero.
