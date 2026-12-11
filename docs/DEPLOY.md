# Publicação — Cloudflare + Neon (PostgreSQL)

Igual ao Kianda e ao Yela-ERP: **cada push para `main` testa e publica automaticamente** (GitHub Actions → Cloudflare Workers). O Replit deixa de ser necessário.

```
Telemóvel / painel ──► yelapay.yelaperformance.com  (Worker «yelapay»)
                         ├─ /            app (index.html), painel, service worker, letras
                         └─ /api/*       API Express ──► Hyperdrive ──► PostgreSQL (Neon, Frankfurt)
```

- Um só Worker serve a aplicação e a API **no mesmo endereço**: a app chama a API no próprio domínio, sem CORS nem configuração.
- O Hyperdrive mantém as ligações ao Neon abertas (menos latência a partir de Luanda) e trata do TLS. A cache de consultas está **desligada**: saldos e pagamentos são sempre lidos da base.
- A aplicação aberta a partir do GitHub Pages também funciona: usa `https://yelapay.yelaperformance.com` como servidor.

## Configuração única (≈ 15 minutos)

### 1. Neon — base de dados

1. Em [neon.com](https://neon.com) → **New project** → nome `yelapay`, Postgres 17, região **AWS Europe Central 1 (Frankfurt)**.
2. No painel do projecto → **Connect** → desligue **Connection pooling** (o Hyperdrive já faz o pooling) → copie a connection string:
   `postgresql://neondb_owner:<PASSWORD>@ep-xxxx-xxxx.eu-central-1.aws.neon.tech/neondb?sslmode=require`

As tabelas são criadas pela primeira publicação. Não é preciso correr nada à mão.

### 2. Cloudflare — token da API

Pode reutilizar o token do Kianda/ERP (`CLOUDFLARE_API_TOKEN`) se tiver estas permissões. Senão, crie um em **My Profile → API Tokens → Create Token → Edit Cloudflare Workers** e acrescente:

| Âmbito | Permissão |
| --- | --- |
| Account · Workers Scripts | Edit |
| Account · Hyperdrive | Edit |
| Zone (yelaperformance.com) · Workers Routes | Edit |
| Zone (yelaperformance.com) · DNS | Edit (para o custom domain) |

A configuração do Hyperdrive (`yelapay-db`) é **criada pela publicação** a partir da connection string. Não precisa de a criar no painel.

### 3. GitHub — secrets e variáveis

Repositório `yelapay-platform` → **Settings → Secrets and variables → Actions**.

**Secrets**

| Nome | Valor |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | token do passo 2 |
| `CLOUDFLARE_ACCOUNT_ID` | o mesmo do Kianda/ERP (painel Cloudflare → barra lateral) |
| `YELAPAY_DATABASE_URL` | connection string do passo 1.2 |
| `YELAPAY_SESSION_SECRET` | segredo aleatório com 32+ caracteres (`openssl rand -base64 48`). Assina as sessões; mudá-lo termina todas as sessões. |
| `YELAPAY_ADMIN_PIN` | PIN de 6 dígitos do administrador (não aceita `000000`, `123456`, …) |

**Variables**

| Nome | Valor |
| --- | --- |
| `YELAPAY_HOSTNAME` | `yelapay.yelaperformance.com` |
| `YELAPAY_ADMIN_PHONE` | telemóvel do administrador, ex.: `+244923000000` |
| `YELAPAY_DEPLOY` | `true` — liga a publicação automática |

O primeiro arranque cria o administrador e a carteira com `YELAPAY_ADMIN_PHONE` e `YELAPAY_ADMIN_PIN`. As publicações seguintes preservam o PIN actual. Se o número pertencer a outra conta ou estiver suspenso, a migração pára. Remova as duas definições após confirmar o acesso ao painel.

### 4. Publicar

**Actions → CI e publicação → Run workflow** (ou qualquer push para `main`). A publicação:

1. migra a base (restrições de saldo, tipos táxi/moto, administrador) e aplica o esquema (`drizzle push`);
2. cria ou actualiza o Hyperdrive `yelapay-db`;
3. publica o Worker `yelapay` e o `SESSION_SECRET`;
4. verifica `https://<YELAPAY_HOSTNAME>/` e `/api/healthz`.

O custom domain cria sozinho o registo DNS e o certificado HTTPS.

## Depois de publicado

- **App**: `https://yelapay.yelaperformance.com/` · **Painel**: `https://yelapay.yelaperformance.com/dashboard.html` · **Demonstração**: `…/?demo=1`.
- **Telemóveis que já tinham a app**: o service worker novo (`yelapay-v9`) substitui o antigo. As páginas vêm sempre da rede quando há ligação.
- **Logs**: Workers & Pages → `yelapay` → **Logs**.
- **Plano**: o PIN é verificado com bcrypt, que gasta CPU. Se surgirem erros de limite de CPU no login, active o **Workers Paid** (5 USD/mês). A conta provavelmente já o tem por causa do ERP.
- **Neon gratuito**: 0,5 GB e 100 horas de computação por mês. Quando está parado suspende-se e retoma sozinho no pedido seguinte.
- **Mudar a base**: altere `YELAPAY_DATABASE_URL` e publique. O Hyperdrive é actualizado na mesma execução.

## Dados do Replit

A base antiga do Replit ficou bloqueada pelo pedido de upgrade. A nova base começa vazia. Se for preciso recuperar dados antigos, é possível exportá-los (`pg_dump`) a partir do Replit com o plano activo e importá-los no Neon antes da primeira publicação; a migração converte os veículos e valida os saldos.

## Desenvolvimento local

Servidor Node, como antes (PostgreSQL local):

```bash
DATABASE_URL=postgres://… SESSION_SECRET=… PORT=5055 pnpm --filter @workspace/api-server dev
```

Runtime Cloudflare local (Worker + ficheiros da app em http://127.0.0.1:8787):

```bash
cd artifacts/api-server
echo 'SESSION_SECRET=um-segredo-local-com-32-caracteres-ou-mais' > .dev.vars
CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=postgres://utilizador:senha@127.0.0.1:5432/yelapay pnpm cf:dev
```
