'use client'

import { useState } from 'react'
import { motion, useReducedMotion } from 'framer-motion'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Eye, EyeOff } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { mapSupabaseError } from '@/lib/errors/mapper'
import { showErrorToast } from '@/lib/errors/toast'

export default function LoginPage() {
  const router = useRouter()
  const shouldReduceMotion = useReducedMotion()
  const [showPassword, setShowPassword] = useState(false)
  const [isLoading, setIsLoading] = useState(false)
  const [formData, setFormData] = useState({
    email: '',
    password: '',
  })

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (isLoading) return
    setIsLoading(true)

    // Create Supabase client with cookie-based auth (@supabase/ssr)
    const supabase = createClient()

    try {
      const { data, error: authError } = await supabase.auth.signInWithPassword({
        email: formData.email,
        password: formData.password,
      })

      if (authError) {
        const mappedError = mapSupabaseError(authError, 'login')
        showErrorToast(mappedError)
        setIsLoading(false)
        return
      }

      if (data.user) {
        const { data: adminUser } = await supabase
          .from('admin_users')
          .select('role, salon_id')
          .eq('user_id', data.user.id)
          .single()

        const typedAdminUser = adminUser as { role: string; salon_id: string | null } | null

        if (typedAdminUser) {
          if (typedAdminUser.role === 'superadmin') {
            router.push('/admin')
          } else {
            router.push('/salon')
          }
        } else {
          showErrorToast({ code: 'AUTHORIZATION_ERROR', message: 'Você não tem permissão para acessar.', action: 'Entre em contato com o administrador.', retryable: false })
          setIsLoading(false)
        }
      }
    } catch (err) {
      const mappedError = mapSupabaseError(err, 'login catch')
      showErrorToast(mappedError)
      setIsLoading(false)
    }
  }

  const fadeIn = {
    initial: { opacity: 0, y: shouldReduceMotion ? 0 : 12 },
    animate: { opacity: 1, y: 0 },
    transition: { duration: shouldReduceMotion ? 0.01 : 0.4, ease: [0.16, 1, 0.3, 1] },
  }

  return (
    <div className="min-h-[100dvh] flex items-center justify-start relative overflow-hidden bg-white">

      {/* Background Image (Full Screen) */}
      <div
        className="fixed inset-0 z-0 bg-cover bg-right bg-no-repeat transition-opacity duration-1000"
        style={{ backgroundImage: 'url("/images/salon-light-bg.png")' }}
        aria-hidden="true"
      />

      {/* Soft Light Fade Gradient: Forte na esquerda (onde fica o form) e sumindo para a direita */}
      <div
        className="fixed inset-0 z-0 bg-gradient-to-r from-white via-white/90 to-transparent sm:via-white/80 backdrop-blur-[2px] sm:backdrop-blur-none transition-all pointer-events-none"
      />

      {/* Dotted Wave Divider (Reference aesthetic) */}
      <div className="fixed inset-y-0 left-[65%] md:left-[65%] lg:left-[60%] xl:left-[55%] 2xl:left-[50%] z-0 pointer-events-none hidden md:block w-[150px]">
        <svg viewBox="0 0 100 1000" preserveAspectRatio="none" className="w-full h-full text-slate-300/40" stroke="currentColor" fill="none">
          <path d="M50,0 C90,250 10,500 50,750 C90,1000 10,1250 50,1500" strokeWidth="2" strokeDasharray="8 8" strokeLinecap="round" />
        </svg>
      </div>

      {/* ── Content ───────────────────────────────────────────────────── */}
      <div className="relative z-10 w-full px-6 md:px-12 py-8 flex flex-col justify-between min-h-[100dvh]">

        {/* Logo (Top Left Corner) */}
        <motion.div
          initial={{ opacity: 0, y: -20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5 }}
          className="w-full"
        >
          <Link
            href="/"
            className="inline-block text-xl md:text-2xl font-logo uppercase tracking-[0.25em] font-semibold text-primary-600 hover:opacity-80 transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/50 rounded-lg py-1"
          >
            PODEROSA AGENDA
          </Link>
        </motion.div>

        {/* Main Content Area */}
        <div className="flex-1 flex flex-col justify-center w-full max-w-[480px] md:ml-32 lg:ml-48 xl:ml-72 py-12">
          {/* Login Card */}
          <motion.div
            initial={{ opacity: 0, x: shouldReduceMotion ? 0 : -20 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: shouldReduceMotion ? 0.01 : 0.6, delay: 0.1, ease: [0.16, 1, 0.3, 1] }}
            className="w-full bg-white/95 backdrop-blur-2xl border border-white/50 rounded-[32px] p-8 sm:p-10 shadow-[0_8px_40px_rgba(0,0,0,0.08)] relative overflow-hidden"
          >
            {/* Card subtle top glare */}
            <div className="absolute top-0 left-0 right-0 h-px bg-gradient-to-r from-transparent via-white to-transparent opacity-80" />

            <div className="relative z-10">
              {/* Header */}
              <div className="text-left mb-8">
                <h1 className="text-2xl font-display font-semibold text-slate-900 mb-2">
                  Acesse sua conta
                </h1>
                <p className="text-slate-500 text-sm">
                  Bem-vindo(a) de volta! Por favor, insira seus dados.
                </p>
              </div>

              {/* Login Form */}
              <form onSubmit={handleSubmit} className="space-y-5">
                {/* Email Field */}
                <div>
                  <label
                    htmlFor="email"
                    className="block text-sm font-medium text-slate-700 mb-2 pl-1"
                  >
                    Email
                  </label>
                  <input
                    id="email"
                    type="email"
                    autoComplete="email"
                    inputMode="email"
                    required
                    value={formData.email}
                    onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                    className="w-full px-5 py-3.5 bg-slate-50/50 border border-slate-200 rounded-2xl text-slate-900 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-primary-500/20 focus:border-primary-500 transition-all duration-200 hover:bg-white"
                    placeholder="seu@email.com"
                  />
                </div>

                {/* Password Field */}
                <div>
                  <label
                    htmlFor="password"
                    className="block text-sm font-medium text-slate-700 mb-2 pl-1"
                  >
                    Senha
                  </label>
                  <div className="relative">
                    <input
                      id="password"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="current-password"
                      required
                      value={formData.password}
                      onChange={(e) => setFormData({ ...formData, password: e.target.value })}
                      className="w-full px-5 py-3.5 pr-12 bg-slate-50/50 border border-slate-200 rounded-2xl text-slate-900 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-primary-500/20 focus:border-primary-500 transition-all duration-200 hover:bg-white"
                      placeholder="••••••••"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      aria-label={showPassword ? 'Ocultar senha' : 'Mostrar senha'}
                      className="absolute right-4 top-1/2 -translate-y-1/2 p-1.5 text-slate-400 hover:text-slate-600 transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/50 rounded-md bg-white shadow-sm border border-slate-100"
                    >
                      {showPassword ? (
                        <EyeOff className="w-4 h-4" aria-hidden="true" />
                      ) : (
                        <Eye className="w-4 h-4" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                </div>

                {/* Forgot Password Link */}
                <div className="flex justify-end pt-1">
                  <Link
                    href="/esqueci-senha"
                    className="text-sm font-medium text-slate-500 hover:text-primary-600 transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/50 rounded-sm"
                  >
                    Esqueceu a senha?
                  </Link>
                </div>

                {/* Submit Button */}
                <button
                  type="submit"
                  disabled={isLoading}
                  className="w-full mt-2 py-4 px-4 bg-primary-500 hover:bg-primary-600 text-white font-semibold rounded-2xl shadow-lg shadow-primary-500/20 hover:shadow-primary-500/30 transition-all duration-300 hover:-translate-y-0.5 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:shadow-primary-500/20 disabled:hover:translate-y-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/50 focus-visible:ring-offset-2 focus-visible:ring-offset-white"
                >
                  {isLoading ? (
                    <span className="flex items-center justify-center gap-2">
                      <span className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" aria-hidden="true" />
                      <span>Entrando...</span>
                    </span>
                  ) : (
                    'Entrar na Plataforma'
                  )}
                </button>
              </form>

              {/* Secondary Actions */}
              <div className="mt-8 text-center">
                <p className="text-slate-500 text-sm">
                  Ainda não possui conta?{' '}
                  <Link
                    href="/cadastro"
                    className="text-primary-600 hover:text-primary-700 font-semibold transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/50 rounded-sm"
                  >
                    Criar conta grátis
                  </Link>
                </p>
              </div>
            </div>
          </motion.div>
        </div>

        {/* Footer Full Width */}
        <motion.footer
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ delay: 0.4, duration: 0.5 }}
          className="w-full mt-12 py-6 border-t border-slate-200/50"
        >
          <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-6 md:px-8">
            <div className="flex flex-wrap items-center gap-6 text-sm font-medium text-slate-600">
              <Link href="/#como-funciona" className="hover:text-primary-600 transition-colors">Sobre</Link>
              <Link href="/termos" className="hover:text-primary-600 transition-colors">Termos & Condições</Link>
              <Link href="/privacidade" className="hover:text-primary-600 transition-colors">Política de Privacidade</Link>
              <Link href="/contato" className="hover:text-primary-600 transition-colors">Contato</Link>
            </div>
            <div className="flex items-center gap-4 text-slate-400">
              <Link href="/ajuda" className="hover:text-primary-600 transition-colors" aria-label="Central de Ajuda">
                Ajuda
              </Link>
              <Link href="/status" className="hover:text-primary-600 transition-colors" aria-label="Status do Sistema">
                Status
              </Link>
            </div>
          </div>
          <div className="mt-4 md:px-8 text-xs text-slate-400">
            © {new Date().getFullYear()} Poderosa Agenda. Todos os direitos reservados.
          </div>
        </motion.footer>
      </div>
    </div>
  )
}