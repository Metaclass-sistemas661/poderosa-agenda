import Link from 'next/link'

export default function NotFoundPage() {
  return (
    <div className="min-h-screen bg-slate-950 text-white flex items-center justify-center p-6">
      <div className="max-w-md w-full bg-slate-900 border border-white/10 rounded-2xl p-8 text-center space-y-5 shadow-2xl">
        <p className="text-5xl font-extrabold text-purple-400">404</p>
        <h1 className="text-xl font-bold">Página não encontrada</h1>
        <p className="text-sm text-slate-400">
          O endereço acessado não existe ou foi movido.
        </p>
        <div className="flex gap-3 pt-2">
          <Link
            href="/"
            className="flex-1 px-4 py-2.5 bg-purple-600 hover:bg-purple-700 rounded-xl text-sm font-medium transition-colors"
          >
            Página Inicial
          </Link>
          <Link
            href="/ajuda"
            className="flex-1 px-4 py-2.5 bg-white/5 hover:bg-white/10 rounded-xl text-sm font-medium transition-colors"
          >
            Central de Ajuda
          </Link>
        </div>
      </div>
    </div>
  )
}
