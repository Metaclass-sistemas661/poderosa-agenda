import { redirect } from 'next/navigation'
import { getTrustedTenantContext } from '@/lib/auth/tenant'

export const dynamic = 'force-dynamic'

export default async function DashboardRedirectPage() {
  try {
    const ctx = await getTrustedTenantContext()
    if (ctx.userRole === 'superadmin' && !ctx.salonId) {
      redirect('/admin')
    }
    redirect('/salon/dashboard')
  } catch {
    redirect('/login')
  }
}
