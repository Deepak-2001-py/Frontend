// Shape of __APP_CONFIG__, injected at build time from config/app.yaml (see vite.config.ts).
interface AppConfigRole {
  label: string
  signup: ('self' | 'invite')[]
}

interface AppConfig {
  urls: { api: string; upload: string }
  api: {
    health: string
    healthReady: string
    auth: {
      base: string
      signup: string
      login: string
      logout: string
      refresh: string
      forgotPassword: string
      changePassword: string
      me: string
      profilePhoto: string
    }
    upload: string
    grades: string
    corrections: string
    marks: string
    workflow: string
    admin: string
    contact: string
  }
  pages: { firstLogin: string }
  roles: Record<'student' | 'teacher' | 'admin', AppConfigRole>
  /** Feature switches of the selected deployment target (app.yaml deployments.<name>.features). */
  features: { invites: boolean; classCodes: boolean; inviteLinks: boolean; pilot: boolean }
  /** Sign-in session settings (app.yaml session, merged with deployments.<name>.session). */
  session: AppSessionConfig
}

interface AppSessionConfig {
  idleMinutes: Record<'student' | 'teacher' | 'admin', number>
  warnSeconds: number
  maxLifetimeHours: { remember: number; default: number }
  refresh: boolean
}

declare const __APP_CONFIG__: AppConfig
