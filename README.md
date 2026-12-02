# Poderosa Agenda — SaaS Multi-Tenant para Salões e Estética

> Plataforma SaaS completa para gestão de salões de beleza, esmalterias, barbearias e clínicas de estética, com agendamento online, controle financeiro e comissões, webhooks, integrações e painel SuperAdmin.

## Estrutura do Projeto

```text
├── apps/
│   └── landing/                    # Aplicação Next.js 14 (Landing + Painel Salão + Painel SuperAdmin + API)
│       ├── src/
│       │   ├── app/                # App Router (Landing pública, /salon/*, /admin/*, /api/*, Server Actions)
│       │   ├── components/         # Componentes de UI e layouts
│       │   ├── contexts/           # ThemeContext, AppearanceContext, SalonLayoutContext
│       │   ├── emails/             # Templates React Email (Resend)
│       │   ├── hooks/              # Custom React Hooks (ViaCEP, tenant, toast)
│       │   ├── lib/                # Segurança, criptografia, rate-limit, formatters, validações, Supabase clients
│       │   └── sections/           # Seções da Landing Page
│       ├── supabase/               # Schema modular, policies RLS e migrations ordenadas (01..29)
│       ├── test/                   # Suíte automatizada de testes unitários e de segurança
│       ├── public/                 # Mídia ativa (imagens/vídeos referenciados em src/)
│       └── apphosting.yaml         # Configuração Firebase App Hosting & Secret Manager
├── .github/workflows/validate.yml  # Pipeline CI (Lint, Typecheck, Testes, Audit, Build, Infra)
└── docs/                           # Documentação técnica e relatórios de atualização
```

## Stack Tecnológica

- **Frontend / Fullstack**: Next.js 14 (App Router), React 18, TypeScript, Tailwind CSS
- **Backend / API / Webhooks**: Next.js Route Handlers, Server Actions (`'use server'`), Zod
- **Banco de Dados & Auth**: Supabase (PostgreSQL + RLS multi-tenant + PgCrypto)
- **Pagamentos & E-mails**: Asaas (Checkout & Webhook verificado na fonte), Resend + Outbox atômico
- **Deploy**: Firebase App Hosting (`us-east4`)

## Comandos Principais

Execute dentro de `apps/landing`:

```bash
cd apps/landing

# Instalar dependências
npm install

# Rodar em desenvolvimento (porta 3001)
npm run dev

# Qualidade, tipagem estrita e testes
npm run lint
npm run typecheck
npm test

# Build de produção
npm run build
```
