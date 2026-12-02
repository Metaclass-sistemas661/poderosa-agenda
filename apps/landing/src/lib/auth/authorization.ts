export type UserRole =
  | 'superadmin'
  | 'owner'
  | 'admin'
  | 'manager'
  | 'support'
  | 'viewer'
  | 'professional'
  | 'receptionist'
  | 'employee'

export class AuthorizationError extends Error {
  public readonly statusCode: number

  constructor(message: string, public code: string) {
    super(message)
    this.name = 'AuthorizationError'
    this.statusCode = code === 'UNAUTHENTICATED' ? 401 : 403
  }
}
