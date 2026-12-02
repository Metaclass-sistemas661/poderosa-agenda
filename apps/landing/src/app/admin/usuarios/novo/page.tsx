'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { motion } from 'framer-motion'
import {
  ArrowLeft,
  User,
  Mail,
  Building2,
  MapPin,
  Key,
  Loader2,
  Check,
  AlertCircle,
  CreditCard,
  Sparkles,
} from 'lucide-react'
import { createSalonManual } from '@/app/actions/provisioning'

export default function NovoUsuarioPage() {
  const router = useRouter()
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState(false)
  const [step, setStep] = useState(1)

  const [formData, setFormData] = useState({
    salonName: '',
    cnpj: '',
    ownerName: '',
    ownerCpf: '',
    email: '',
    phone: '',
    address: '',
    city: '',
    state: '',
    plan: 'monthly' as 'monthly' | 'annual',
    professionalsCount: '1-3',
  })

  const handleSubmit = async () => {
    if (!formData.salonName || !formData.ownerName || !formData.email || !formData.phone || !formData.city || !formData.state) {
      setError('Preencha todos os campos obrigatórios antes de criar o salão.')
      return
    }

    setIsLoading(true)
    setError('')

    try {
      const result = await createSalonManual({
        salon_name: formData.salonName,
        owner_name: formData.ownerName,
        email: formData.email,
        phone: formData.phone,
        city: formData.city,
        state: formData.state,
        professionals: formData.professionalsCount,
        plan_type: formData.plan,
      })

      if (!result.success) {
        setError(result.error || 'Erro ao iniciar provisionamento do salão.')
        setIsLoading(false)
        return
      }

      setSuccess(true)

      setTimeout(() => {
        router.push('/admin/saloes')
      }, 2000)
    } catch {
      setError('Erro ao criar salão. Tente novamente.')
    }

    setIsLoading(false)
  }

  const steps = [
    { number: 1, title: 'Salão', icon: Building2 },
    { number: 2, title: 'Proprietário', icon: User },
    { number: 3, title: 'Endereço', icon: MapPin },
    { number: 4, title: 'Plano', icon: CreditCard },
    { number: 5, title: 'Revisão', icon: Key },
  ]

  const plans = [
    { id: 'monthly', name: 'Mensal', price: 'R$ 49,90/mês', features: ['Agenda online completa', 'Gestão financeira e comissões', 'Cobrança recorrente mensal'] },
    { id: 'annual', name: 'Anual', price: 'R$ 478,80/ano', features: ['Economia anual (R$ 39,90/mês)', 'Gestão completa de profissionais', 'Suporte prioritário'] },
  ]

  if (success) {
    return (
      <div className="min-h-[80vh] flex items-center justify-center">
        <motion.div
          initial={{ opacity: 0, scale: 0.9 }}
          animate={{ opacity: 1, scale: 1 }}
          className="text-center"
        >
          <div className="w-20 h-20 bg-emerald-500/20 rounded-full flex items-center justify-center mx-auto mb-6">
            <Check className="w-10 h-10 text-emerald-400" />
          </div>
          <h2 className="text-2xl font-bold text-white mb-2">Provisionamento Iniciado!</h2>
          <p className="text-gray-400 mb-4">
            {formData.salonName} foi encaminhado para pagamento e criação automática de acesso.
          </p>
          <p className="text-gray-500 text-sm">Redirecionando...</p>
        </motion.div>
      </div>
    )
  }

  return (
    <div className="min-h-screen">
      {/* Header */}
      <div className="flex items-center justify-between mb-8">
        <div className="flex items-center gap-4">
          <button
            onClick={() => router.back()}
            className="p-2 text-gray-400 hover:text-white hover:bg-white/5 rounded-xl transition-colors"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div>
            <h1 className="text-2xl font-bold text-white">Novo Salão</h1>
            <p className="text-gray-400 text-sm">Cadastre um novo salão pelo pipeline canônico do servidor</p>
          </div>
        </div>
      </div>

      <div className="flex gap-8">
        {/* Sidebar - Steps */}
        <div className="hidden lg:block w-64 flex-shrink-0">
          <div className="bg-[#1a2332] rounded-2xl border border-white/5 p-4 sticky top-24">
            <h3 className="text-sm font-medium text-gray-400 mb-4 px-2">Etapas</h3>
            <nav className="space-y-1">
              {steps.map((s) => (
                <button
                  key={s.number}
                  onClick={() => setStep(s.number)}
                  className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-left transition-all ${
                    step === s.number
                      ? 'bg-emerald-500/10 text-emerald-400'
                      : step > s.number
                      ? 'text-gray-300 hover:bg-white/5'
                      : 'text-gray-500 hover:bg-white/5'
                  }`}
                >
                  <div className={`w-8 h-8 rounded-lg flex items-center justify-center ${
                    step === s.number
                      ? 'bg-emerald-500 text-white'
                      : step > s.number
                      ? 'bg-emerald-500/20 text-emerald-400'
                      : 'bg-white/5 text-gray-500'
                  }`}>
                    {step > s.number ? (
                      <Check className="w-4 h-4" />
                    ) : (
                      <s.icon className="w-4 h-4" />
                    )}
                  </div>
                  <span className="text-sm font-medium">{s.title}</span>
                </button>
              ))}
            </nav>
          </div>
        </div>

        {/* Main Content */}
        <div className="flex-1 max-w-2xl">
          {/* Mobile Steps */}
          <div className="lg:hidden mb-6">
            <div className="flex items-center justify-between bg-[#1a2332] rounded-xl p-3">
              {steps.map((s, i) => (
                <div key={s.number} className="flex items-center">
                  <div className={`w-8 h-8 rounded-lg flex items-center justify-center ${
                    step === s.number
                      ? 'bg-emerald-500 text-white'
                      : step > s.number
                      ? 'bg-emerald-500/20 text-emerald-400'
                      : 'bg-white/5 text-gray-500'
                  }`}>
                    {step > s.number ? <Check className="w-4 h-4" /> : <span className="text-sm">{s.number}</span>}
                  </div>
                  {i < steps.length - 1 && (
                    <div className={`w-8 h-0.5 ${step > s.number ? 'bg-emerald-500' : 'bg-white/10'}`} />
                  )}
                </div>
              ))}
            </div>
          </div>

          {error && (
            <motion.div
              initial={{ opacity: 0, y: -10 }}
              animate={{ opacity: 1, y: 0 }}
              className="mb-6 p-4 bg-red-500/10 border border-red-500/20 rounded-xl text-red-400 flex items-center gap-3"
            >
              <AlertCircle className="w-5 h-5 flex-shrink-0" />
              {error}
            </motion.div>
          )}

          <motion.div
            key={step}
            initial={{ opacity: 0, x: 20 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.3 }}
            className="bg-[#1a2332] rounded-2xl border border-white/5 p-6 lg:p-8"
          >
            {/* Step 1 - Dados do Salão */}
            {step === 1 && (
              <>
                <div className="flex items-center gap-3 mb-6">
                  <div className="w-10 h-10 bg-emerald-500/20 rounded-xl flex items-center justify-center">
                    <Building2 className="w-5 h-5 text-emerald-400" />
                  </div>
                  <div>
                    <h2 className="text-lg font-bold text-white">Dados do Salão</h2>
                    <p className="text-gray-400 text-sm">Informações básicas do estabelecimento</p>
                  </div>
                </div>

                <div className="space-y-4">
                  <div>
                    <label className="block text-sm text-gray-400 mb-2">Nome do Salão *</label>
                    <input
                      type="text"
                      required
                      value={formData.salonName}
                      onChange={(e) => setFormData({ ...formData, salonName: e.target.value })}
                      placeholder="Ex: Salão Beleza Total"
                      className="w-full px-4 py-3 bg-[#0f1419] border border-white/10 rounded-xl text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                  </div>

                  <div>
                    <label className="block text-sm text-gray-400 mb-2">CNPJ (opcional)</label>
                    <input
                      type="text"
                      value={formData.cnpj}
                      onChange={(e) => setFormData({ ...formData, cnpj: e.target.value })}
                      placeholder="00.000.000/0001-00"
                      className="w-full px-4 py-3 bg-[#0f1419] border border-white/10 rounded-xl text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                  </div>
                </div>
              </>
            )}

            {/* Step 2 - Proprietário */}
            {step === 2 && (
              <>
                <div className="flex items-center gap-3 mb-6">
                  <div className="w-10 h-10 bg-blue-500/20 rounded-xl flex items-center justify-center">
                    <User className="w-5 h-5 text-blue-400" />
                  </div>
                  <div>
                    <h2 className="text-lg font-bold text-white">Dados do Proprietário</h2>
                    <p className="text-gray-400 text-sm">Responsável pela conta</p>
                  </div>
                </div>

                <div className="space-y-4">
                  <div>
                    <label className="block text-sm text-gray-400 mb-2">Nome Completo *</label>
                    <input
                      type="text"
                      required
                      value={formData.ownerName}
                      onChange={(e) => setFormData({ ...formData, ownerName: e.target.value })}
                      placeholder="Maria Silva"
                      className="w-full px-4 py-3 bg-[#0f1419] border border-white/10 rounded-xl text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                  </div>

                  <div>
                    <label className="block text-sm text-gray-400 mb-2">CPF (opcional)</label>
                    <input
                      type="text"
                      value={formData.ownerCpf}
                      onChange={(e) => setFormData({ ...formData, ownerCpf: e.target.value })}
                      placeholder="000.000.000-00"
                      className="w-full px-4 py-3 bg-[#0f1419] border border-white/10 rounded-xl text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                  </div>

                  <div>
                    <label className="block text-sm text-gray-400 mb-2">Email *</label>
                    <input
                      type="email"
                      required
                      value={formData.email}
                      onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                      placeholder="contato@salao.com"
                      className="w-full px-4 py-3 bg-[#0f1419] border border-white/10 rounded-xl text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                  </div>

                  <div>
                    <label className="block text-sm text-gray-400 mb-2">WhatsApp *</label>
                    <input
                      type="tel"
                      required
                      value={formData.phone}
                      onChange={(e) => setFormData({ ...formData, phone: e.target.value })}
                      placeholder="(11) 99999-9999"
                      className="w-full px-4 py-3 bg-[#0f1419] border border-white/10 rounded-xl text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                  </div>
                </div>
              </>
            )}

            {/* Step 3 - Endereço */}
            {step === 3 && (
              <>
                <div className="flex items-center gap-3 mb-6">
                  <div className="w-10 h-10 bg-purple-500/20 rounded-xl flex items-center justify-center">
                    <MapPin className="w-5 h-5 text-purple-400" />
                  </div>
                  <div>
                    <h2 className="text-lg font-bold text-white">Endereço</h2>
                    <p className="text-gray-400 text-sm">Localização do salão</p>
                  </div>
                </div>

                <div className="space-y-4">
                  <div>
                    <label className="block text-sm text-gray-400 mb-2">Endereço Completo (opcional)</label>
                    <input
                      type="text"
                      value={formData.address}
                      onChange={(e) => setFormData({ ...formData, address: e.target.value })}
                      placeholder="Rua das Flores, 123 - Centro"
                      className="w-full px-4 py-3 bg-[#0f1419] border border-white/10 rounded-xl text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label className="block text-sm text-gray-400 mb-2">Cidade *</label>
                      <input
                        type="text"
                        required
                        value={formData.city}
                        onChange={(e) => setFormData({ ...formData, city: e.target.value })}
                        placeholder="São Paulo"
                        className="w-full px-4 py-3 bg-[#0f1419] border border-white/10 rounded-xl text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                      />
                    </div>
                    <div>
                      <label className="block text-sm text-gray-400 mb-2">Estado *</label>
                      <select
                        required
                        value={formData.state}
                        onChange={(e) => setFormData({ ...formData, state: e.target.value })}
                        className="w-full px-4 py-3 bg-[#0f1419] border border-white/10 rounded-xl text-white focus:outline-none focus:ring-2 focus:ring-emerald-500"
                      >
                        <option value="">Selecione</option>
                        {['AC','AL','AP','AM','BA','CE','DF','ES','GO','MA','MT','MS','MG','PA','PB','PR','PE','PI','RJ','RN','RS','RO','RR','SC','SP','SE','TO'].map(uf => (
                          <option key={uf} value={uf}>{uf}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                </div>
              </>
            )}

            {/* Step 4 - Plano */}
            {step === 4 && (
              <>
                <div className="flex items-center gap-3 mb-6">
                  <div className="w-10 h-10 bg-amber-500/20 rounded-xl flex items-center justify-center">
                    <CreditCard className="w-5 h-5 text-amber-400" />
                  </div>
                  <div>
                    <h2 className="text-lg font-bold text-white">Plano e Configurações</h2>
                    <p className="text-gray-400 text-sm">Defina o plano e quantidade de profissionais</p>
                  </div>
                </div>

                <div className="space-y-6">
                  <div>
                    <label className="block text-sm text-gray-400 mb-3">Selecione o Plano</label>
                    <div className="space-y-3">
                      {plans.map((plan) => (
                        <button
                          key={plan.id}
                          type="button"
                          onClick={() => setFormData({ ...formData, plan: plan.id as 'monthly' | 'annual' })}
                          className={`w-full p-4 rounded-xl border text-left transition-all ${
                            formData.plan === plan.id
                              ? 'border-emerald-500 bg-emerald-500/10'
                              : 'border-white/10 hover:border-white/20 bg-[#0f1419]'
                          }`}
                        >
                          <div className="flex items-center justify-between mb-2">
                            <span className="text-white font-medium">{plan.name}</span>
                            <span className={`font-bold ${formData.plan === plan.id ? 'text-emerald-400' : 'text-gray-300'}`}>
                              {plan.price}
                            </span>
                          </div>
                          <div className="flex flex-wrap gap-2">
                            {plan.features.map((f, i) => (
                              <span key={i} className="text-xs text-gray-400 bg-white/5 px-2 py-1 rounded">
                                {f}
                              </span>
                            ))}
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <label className="block text-sm text-gray-400 mb-2">Quantidade de Profissionais</label>
                    <select
                      value={formData.professionalsCount}
                      onChange={(e) => setFormData({ ...formData, professionalsCount: e.target.value })}
                      className="w-full px-4 py-3 bg-[#0f1419] border border-white/10 rounded-xl text-white focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    >
                      <option value="1">Apenas 1</option>
                      <option value="2-3">2 a 3</option>
                      <option value="4-5">4 a 5</option>
                      <option value="6-10">6 a 10</option>
                      <option value="10+">Mais de 10</option>
                    </select>
                  </div>
                </div>
              </>
            )}

            {/* Step 5 - Provisionamento Seguro */}
            {step === 5 && (
              <>
                <div className="flex items-center gap-3 mb-6">
                  <div className="w-10 h-10 bg-emerald-500/20 rounded-xl flex items-center justify-center">
                    <Key className="w-5 h-5 text-emerald-400" />
                  </div>
                  <div>
                    <h2 className="text-lg font-bold text-white">Confirmação e Provisionamento</h2>
                    <p className="text-gray-400 text-sm">Link de pagamento e senha temporária gerados no servidor</p>
                  </div>
                </div>

                <div className="space-y-4">
                  <div className="p-4 bg-blue-500/10 border border-blue-500/20 rounded-xl">
                    <div className="flex items-center gap-2 text-blue-400 mb-1">
                      <Mail className="w-4 h-4" />
                      <span className="font-medium">E-mail do proprietário</span>
                    </div>
                    <p className="text-white">{formData.email || 'Não definido'}</p>
                  </div>

                  <div className="p-4 bg-emerald-500/10 border border-emerald-500/20 rounded-xl text-sm text-gray-300 space-y-1">
                    <p><strong className="text-white">Salão:</strong> {formData.salonName}</p>
                    <p><strong className="text-white">Cidade/UF:</strong> {formData.city} - {formData.state}</p>
                    <p><strong className="text-white">Plano:</strong> {formData.plan === 'annual' ? 'Anual (R$ 478,80/ano)' : 'Mensal (R$ 49,90/mês)'}</p>
                    <p className="text-xs text-gray-400 pt-2">
                      Ao confirmar, o fluxo canônico enviará o link de checkout ao cliente e provisionará o tenant com senha criptografada automática após confirmação do pagamento.
                    </p>
                  </div>
                </div>
              </>
            )}

            {/* Navigation */}
            <div className="flex gap-3 mt-8 pt-6 border-t border-white/5">
              {step > 1 && (
                <button
                  type="button"
                  onClick={() => setStep(step - 1)}
                  className="px-6 py-3 bg-white/5 text-gray-400 hover:text-white rounded-xl transition-colors font-medium"
                >
                  Voltar
                </button>
              )}
              <div className="flex-1" />
              {step < 5 ? (
                <button
                  type="button"
                  onClick={() => setStep(step + 1)}
                  disabled={
                    (step === 1 && !formData.salonName) ||
                    (step === 2 && (!formData.ownerName || !formData.email || !formData.phone)) ||
                    (step === 3 && (!formData.city || !formData.state))
                  }
                  className="px-6 py-3 bg-gradient-to-r from-emerald-500 to-teal-600 text-white font-medium rounded-xl hover:shadow-lg transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Próximo
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleSubmit}
                  disabled={isLoading}
                  className="px-8 py-3 bg-gradient-to-r from-emerald-500 to-teal-600 text-white font-medium rounded-xl hover:shadow-lg transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
                >
                  {isLoading ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      Provisionando...
                    </>
                  ) : (
                    <>
                      <Sparkles className="w-4 h-4" />
                      Criar Salão
                    </>
                  )}
                </button>
              )}
            </div>
          </motion.div>
        </div>
      </div>
    </div>
  )
}
