'use client'

import { useEffect } from 'react'
import Link from 'next/link'

export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  useEffect(() => {
    console.error('[App ErrorBoundary]', error)
  }, [error])

  return (
    <div className="min-h-screen bg-slate-950 text-white flex items-center justify-center p-6">
      <div className="max-w-md w-full bg-slate-900 border border-white/10 rounded-2xl p-8 text-center space-y-5 shadow-2xl">
        <div className="w-14 h-14 mx-auto rounded-2xl bg-red-500/15 border border-red-500/30 flex items-center justify-center text-2xl">
          !
        </div>
        <h1 className="text-xl font-bold">Algo deu errado</h1>
        <p className="text-sm text-slate-400">
          Ocorreu uma falha inesperada ao processar esta tela. Nossa equipe já foi notificada.
        </p>
        {error.digest && (
          <p className="text-xs font-mono text-slate-500">Código: {error.digest}</p>
        )}
        <div className="flex gap-3 pt-2">
          <button
            type="button"
            onClick={() => reset()}
            className="flex-1 px-4 py-2.5 bg-purple-600 hover:bg-purple-700 rounded-xl text-sm font-medium transition-colors"
          >
            Tentar novamente
          </button>
          <Link
            href="/"
            className="flex-1 px-4 py-2.5 bg-white/5 hover:bg-white/10 rounded-xl text-sm font-medium transition-colors"
          >
            Início
          </Link>
        </div>
      </div>
    </div>
  )
}
