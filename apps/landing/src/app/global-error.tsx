'use client'

export default function GlobalError({
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  return (
    <html lang="pt-BR">
      <body className="min-h-screen bg-slate-950 text-white flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-slate-900 border border-white/10 rounded-2xl p-8 text-center space-y-5">
          <h1 className="text-xl font-bold">Erro crítico na aplicação</h1>
          <p className="text-sm text-slate-400">
            Recarregue a página ou tente novamente em instantes.
          </p>
          <button
            type="button"
            onClick={() => reset()}
            className="px-5 py-2.5 bg-purple-600 hover:bg-purple-700 rounded-xl text-sm font-medium"
          >
            Recarregar
          </button>
        </div>
      </body>
    </html>
  )
}
