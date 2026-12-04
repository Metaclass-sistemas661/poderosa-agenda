'use client'

import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion } from 'framer-motion'
import {
  AlertCircle,
  Download,
  FileSpreadsheet,
  FileText,
  Loader2,
  ShieldCheck,
  X,
} from 'lucide-react'
import type { ExportClientsFormat, ExportClientsScope } from '@/lib/export/clients-data'

interface ExportClientsModalProps {
  isOpen: boolean
  onClose: () => void
  searchTerm: string
  counts: {
    all: number
    filtered: number
    vip: number
    churnRisk: number
  }
  onSuccess: (message: string) => void
  onError: (message: string) => void
}

function extractFilename(contentDisposition: string | null, format: ExportClientsFormat): string {
  if (contentDisposition) {
    const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(contentDisposition)
    if (utf8Match?.[1]) {
      try {
        return decodeURIComponent(utf8Match[1].trim())
      } catch {
        // fallback para regex padrão
      }
    }
    const asciiMatch = /filename="?([^";]+)"?/i.exec(contentDisposition)
    if (asciiMatch?.[1]) {
      return asciiMatch[1].trim()
    }
  }
  return `clientes-salao.${format}`
}

export function ExportClientsModal({
  isOpen,
  onClose,
  searchTerm,
  counts,
  onSuccess,
  onError,
}: ExportClientsModalProps) {
  const [format, setFormat] = useState<ExportClientsFormat>('xlsx')
  const [scope, setScope] = useState<ExportClientsScope>('all')
  const [maskSensitiveData, setMaskSensitiveData] = useState(true)
  const [isExporting, setIsExporting] = useState(false)
  const [inlineError, setInlineError] = useState<string | null>(null)

  const hasActiveSearch = Boolean(searchTerm.trim())

  useEffect(() => {
    if (!isOpen) return
    setInlineError(null)
    if (!hasActiveSearch && scope === 'filtered') {
      setScope('all')
    }
  }, [isOpen, hasActiveSearch, scope])

  useEffect(() => {
    if (!isOpen) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isExporting) {
        onClose()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, isExporting, onClose])

  const selectedCount =
    scope === 'filtered'
      ? counts.filtered
      : scope === 'vip'
      ? counts.vip
      : scope === 'churn_risk'
      ? counts.churnRisk
      : counts.all

  const handleExport = async () => {
    if (selectedCount === 0) {
      setInlineError('Não há clientes correspondentes ao filtro selecionado.')
      return
    }

    setIsExporting(true)
    setInlineError(null)
    let objectUrl: string | null = null

    try {
      const response = await fetch('/api/salon/clients/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          format,
          scope,
          search: searchTerm.trim(),
          maskSensitiveData,
        }),
      })

      if (!response.ok) {
        const errorBody = (await response.json().catch(() => null)) as { error?: string } | null
        const msg = errorBody?.error || 'Falha ao gerar o relatório de clientes.'
        setInlineError(msg)
        onError(msg)
        return
      }

      const blob = await response.blob()
      const filename = extractFilename(response.headers.get('content-disposition'), format)
      objectUrl = URL.createObjectURL(blob)

      const link = document.createElement('a')
      link.href = objectUrl
      link.download = filename
      link.style.display = 'none'
      document.body.appendChild(link)
      link.click()
      document.body.removeChild(link)

      const formatLabel = format === 'xlsx' ? 'Excel (.xlsx)' : 'PDF Executivo'
      onSuccess(`Relatório ${formatLabel} exportado com sucesso (${selectedCount} cliente${selectedCount === 1 ? '' : 's'})!`)
      onClose()
    } catch {
      const msg = 'Erro de conexão ao gerar relatório. Verifique sua rede e tente novamente.'
      setInlineError(msg)
      onError(msg)
    } finally {
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl)
      }
      setIsExporting(false)
    }
  }

  if (typeof window === 'undefined') return null

  return createPortal(
    <AnimatePresence>
      {isOpen && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 bg-black/60 z-[70] backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => !isExporting && onClose()}
        >
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-labelledby="export-clients-title"
            data-lenis-prevent
            initial={{ opacity: 0, scale: 0.96, y: 16 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 16 }}
            onClick={(e) => e.stopPropagation()}
            className="bg-white dark:bg-[#1a2332] rounded-3xl w-full max-w-lg shadow-2xl border border-slate-200 dark:border-white/10 overflow-hidden"
          >
            {/* Header */}
            <div className="flex items-center justify-between px-6 py-5 border-b border-slate-100 dark:border-white/10 bg-slate-50/70 dark:bg-white/[0.02]">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-primary-500/10 flex items-center justify-center text-primary-600 dark:text-primary-400">
                  <Download className="w-5 h-5" />
                </div>
                <div>
                  <h2 id="export-clients-title" className="text-lg font-bold text-slate-900 dark:text-white">
                    Exportar Base de Clientes
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-gray-400">
                    Relatório gerencial auditado (padrão Brasil / LGPD)
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={onClose}
                disabled={isExporting}
                aria-label="Fechar modal de exportação"
                className="p-2 text-slate-400 hover:text-slate-600 dark:hover:text-white rounded-xl hover:bg-slate-100 dark:hover:bg-white/10 transition-colors disabled:opacity-50"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Body */}
            <div className="p-6 space-y-5 max-h-[75vh] overflow-y-auto custom-scrollbar">
              {/* Formato */}
              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-gray-400 mb-2.5">
                  1. Formato do Arquivo
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => setFormat('xlsx')}
                    className={`p-3.5 rounded-2xl border-2 text-left transition-all ${
                      format === 'xlsx'
                        ? 'border-emerald-500 bg-emerald-50/70 dark:bg-emerald-500/10'
                        : 'border-slate-200 dark:border-white/10 hover:border-slate-300 dark:hover:border-white/20'
                    }`}
                  >
                    <div className="flex items-center gap-2 mb-1.5">
                      <FileSpreadsheet
                        className={`w-5 h-5 ${format === 'xlsx' ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-400'}`}
                      />
                      <span className="font-bold text-sm text-slate-900 dark:text-white">Excel (.xlsx)</span>
                    </div>
                    <p className="text-[11px] text-slate-500 dark:text-gray-400 leading-snug">
                      Planilha nativa com 2 abas, filtros, totais em R$ e proteção contra fórmulas.
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={() => setFormat('pdf')}
                    className={`p-3.5 rounded-2xl border-2 text-left transition-all ${
                      format === 'pdf'
                        ? 'border-primary-500 bg-primary-50/70 dark:bg-primary-500/10'
                        : 'border-slate-200 dark:border-white/10 hover:border-slate-300 dark:hover:border-white/20'
                    }`}
                  >
                    <div className="flex items-center gap-2 mb-1.5">
                      <FileText
                        className={`w-5 h-5 ${format === 'pdf' ? 'text-primary-600 dark:text-primary-400' : 'text-slate-400'}`}
                      />
                      <span className="font-bold text-sm text-slate-900 dark:text-white">PDF Executivo</span>
                    </div>
                    <p className="text-[11px] text-slate-500 dark:text-gray-400 leading-snug">
                      A4 paisagem com marca do salão, KPIs de retenção e paginação corporativa.
                    </p>
                  </button>
                </div>
              </div>

              {/* Escopo */}
              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-gray-400 mb-2.5">
                  2. Segmentação dos Clientes
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {[
                    { id: 'all' as const, label: 'Base completa', count: counts.all, disabled: false },
                    {
                      id: 'filtered' as const,
                      label: hasActiveSearch ? 'Busca atual' : 'Busca atual (vazia)',
                      count: counts.filtered,
                      disabled: !hasActiveSearch,
                    },
                    { id: 'vip' as const, label: 'Somente VIPs', count: counts.vip, disabled: false },
                    {
                      id: 'churn_risk' as const,
                      label: 'Risco de retenção (>90d)',
                      count: counts.churnRisk,
                      disabled: false,
                    },
                  ].map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      disabled={item.disabled}
                      onClick={() => setScope(item.id)}
                      className={`flex items-center justify-between px-3.5 py-2.5 rounded-xl border text-left text-xs font-semibold transition-all disabled:opacity-45 disabled:cursor-not-allowed ${
                        scope === item.id
                          ? 'border-primary-500 bg-primary-50 dark:bg-primary-500/15 text-primary-700 dark:text-primary-300'
                          : 'border-slate-200 dark:border-white/10 text-slate-700 dark:text-gray-200 hover:bg-slate-50 dark:hover:bg-white/5'
                      }`}
                    >
                      <span>{item.label}</span>
                      <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-white/10 text-slate-700 dark:text-gray-200 font-bold">
                        {item.count}
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              {/* LGPD Toggle */}
              <div className="rounded-2xl border border-emerald-200 dark:border-emerald-500/20 bg-emerald-50/60 dark:bg-emerald-500/5 p-4">
                <label className="flex items-start gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={maskSensitiveData}
                    onChange={(e) => setMaskSensitiveData(e.target.checked)}
                    className="mt-0.5 h-4 w-4 rounded border-emerald-400 text-emerald-600 focus:ring-emerald-500"
                  />
                  <div className="flex-1">
                    <div className="flex items-center gap-1.5 text-xs font-bold text-emerald-900 dark:text-emerald-300">
                      <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                      Proteção LGPD — Mascarar CPF (***.XXX.XXX-**)
                    </div>
                    <p className="text-[11px] text-emerald-800/80 dark:text-emerald-200/70 mt-1 leading-relaxed">
                      Recomendado para envio por e-mail/WhatsApp ou conferência gerencial. Todas as exportações ficam registradas em trilha de auditoria.
                    </p>
                  </div>
                </label>
              </div>

              {inlineError && (
                <div className="flex items-center gap-2 p-3 rounded-xl bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/20 text-red-700 dark:text-red-300 text-xs font-medium">
                  <AlertCircle className="w-4 h-4 flex-shrink-0" />
                  <span>{inlineError}</span>
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="px-6 py-4 border-t border-slate-100 dark:border-white/10 bg-slate-50/50 dark:bg-white/[0.01] flex items-center justify-between gap-3">
              <span className="text-xs text-slate-500 dark:text-gray-400">
                <strong className="text-slate-900 dark:text-white">{selectedCount}</strong> registro(s) selecionado(s)
              </span>
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={isExporting}
                  className="px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-white/5 dark:hover:bg-white/10 text-slate-700 dark:text-gray-300 text-xs font-bold transition-colors disabled:opacity-50"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  onClick={handleExport}
                  disabled={isExporting || selectedCount === 0}
                  className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-primary-600 hover:bg-primary-700 text-white text-xs font-bold shadow-md shadow-primary-500/20 transition-all disabled:opacity-50"
                >
                  {isExporting ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      Gerando {format.toUpperCase()}...
                    </>
                  ) : (
                    <>
                      <Download className="w-4 h-4" />
                      Baixar {format === 'xlsx' ? 'Excel (.xlsx)' : 'PDF'}
                    </>
                  )}
                </button>
              </div>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body
  )
}
