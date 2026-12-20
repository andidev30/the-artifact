import { useEffect, useState } from 'react'

export type AppConfig = {
  selfHosted: boolean
  googleSignIn: boolean
  // False when the server can't send email: people sign in with a password instead of a link
  emailSignIn: boolean
  // No accounts yet on a server without email; the sign-up page shows the setup form
  needsSetup: boolean
  // No accounts yet on a self-hosted install: the first one needs the setup code from the server log
  setupCode?: boolean
  // Without email: whether people may create a password account on their own (sign-up policy allows it)
  passwordSignUp?: boolean
  // Set by the instance admin; shown in the signed-in header
  instanceName?: string | null
  // Off on the hosted service until the Organization plan has billing: the app hides the ways to create one
  newOrganizations?: boolean
  // Enterprise single sign-on buttons (self-hosted with a license); empty otherwise
  sso?: { id: string; name: string }[]
  // Pages can be downloaded as PDFs: the server has the browser that renders thumbnails
  pdf?: boolean
  // The AI editor and its settings; off with AI_ENABLED=false
  ai?: boolean
  // The API didn't answer (restarting, or down); the other fields are guesses
  unreachable?: boolean
}

// Fetched once per page load and shared by every component that asks
let pending: Promise<AppConfig> | null = null

function loadConfig(): Promise<AppConfig> {
  pending ??= fetch('/api/config')
    .then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
    .catch(() => {
      pending = null
      // Without an answer, assume the server's own default: a self-hosted install
      return { selfHosted: true, googleSignIn: false, emailSignIn: true, needsSetup: false, unreachable: true }
    })
  return pending
}

// null until the config has loaded
export function useConfig(): AppConfig | null {
  const [config, setConfig] = useState<AppConfig | null>(null)
  useEffect(() => {
    let active = true
    loadConfig().then((c) => active && setConfig(c))
    return () => {
      active = false
    }
  }, [])
  return config
}
