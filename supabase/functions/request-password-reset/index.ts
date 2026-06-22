// request-password-reset — endpoint public (verify_jwt = false requis au déploiement)
// Génère un lien Supabase recovery et l'envoie via Brevo API pour Brimot Facturation.
// Contourne Supabase SMTP qui peut retourner 500 unexpected_failure.
// Retourne toujours { success: true } : ne révèle jamais si le compte existe.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
}

function getAppBaseUrl(req: Request): string {
  const configured =
    (Deno.env.get('BRIMOT_APP_URL') || Deno.env.get('SITE_URL') || '').trim()
  if (configured) {
    return configured.replace(/\/$/, '').replace(/\/app$/, '')
  }

  const origin = (req.headers.get('origin') || '').trim()
  if (origin) {
    return origin.replace(/\/$/, '')
  }

  return ''
}

function buildResetEmailHtml(actionLink: string, senderName: string): string {
  const safeLink = actionLink.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
</head>
<body style="font-family:system-ui,-apple-system,sans-serif;background:#f9fafb;margin:0;padding:32px 16px;">
  <table width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;">
    <tr>
      <td style="background:#ffffff;border-radius:12px;padding:40px 36px;box-shadow:0 1px 3px rgba(0,0,0,.08);">

        <p style="font-size:26px;font-weight:800;letter-spacing:.06em;margin:0 0 28px;color:#111111;">
          <span style="color:#0ea5e9;">B</span>RIMOT
        </p>

        <h1 style="font-size:20px;font-weight:700;color:#111111;margin:0 0 12px;line-height:1.3;">
          Réinitialisation de votre mot de passe
        </h1>

        <p style="color:#4b5563;font-size:15px;line-height:1.6;margin:0 0 28px;">
          Vous avez demandé la réinitialisation du mot de passe de votre compte Brimot Facturation.<br>
          Cliquez sur le bouton ci-dessous pour définir un nouveau mot de passe.
          Ce lien est valable pendant <strong>24 heures</strong>.
        </p>

        <p style="margin:0 0 28px;">
          <a href="${safeLink}"
             style="display:inline-block;background:#0ea5e9;color:#ffffff;text-decoration:none;
                    padding:13px 30px;border-radius:8px;font-weight:700;font-size:15px;">
            Définir un nouveau mot de passe
          </a>
        </p>

        <p style="color:#6b7280;font-size:13px;margin:0 0 6px;">
          Si le bouton ne fonctionne pas, copiez-collez ce lien dans votre navigateur :
        </p>
        <p style="word-break:break-all;font-size:12px;color:#9ca3af;margin:0 0 28px;">${safeLink}</p>

        <hr style="border:none;border-top:1px solid #e5e7eb;margin:0 0 20px;">

        <p style="color:#9ca3af;font-size:12px;margin:0;line-height:1.6;">
          Si vous n'êtes pas à l'origine de cette demande, ignorez simplement cet e-mail.
          Votre mot de passe restera inchangé.
        </p>

      </td>
    </tr>
    <tr>
      <td style="padding:16px 0;text-align:center;">
        <p style="color:#9ca3af;font-size:12px;margin:0;">${senderName} · Portail de facturation interne</p>
      </td>
    </tr>
  </table>
</body>
</html>`
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405)
  }

  const supabaseUrl      = Deno.env.get('SUPABASE_URL')!
  const serviceRoleKey   = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  const brevoApiKey      = Deno.env.get('BREVO_API_KEY')
  const brevoSender      = Deno.env.get('BRIMOT_FROM_EMAIL')
    ?? Deno.env.get('BREVO_EMAIL_SENDER')
    ?? 'info@brimot.ch'
  const brevoSenderName  = Deno.env.get('BREVO_EMAIL_SENDER_NAME') ?? 'Brimot Facturation'
  const siteUrl          = getAppBaseUrl(req)

  if (!brevoApiKey) {
    console.error('[request-password-reset] BREVO_API_KEY manquant')
    return jsonResponse({ success: true })
  }

  if (!siteUrl) {
    console.error('[request-password-reset] BRIMOT_APP_URL manquant — impossible de générer le lien de retour')
    return jsonResponse({ success: true })
  }

  let email: string
  try {
    const body = await req.json()
    email = String(body.email ?? '').trim().toLowerCase()
  } catch {
    return jsonResponse({ success: true })
  }

  if (!email || !isValidEmail(email)) {
    return jsonResponse({ success: true })
  }

  const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  })

  const redirectTo = `${siteUrl}/login/reset-password.html`

  const { data: linkData, error: genError } = await supabaseAdmin.auth.admin.generateLink({
    type: 'recovery',
    email,
    options: { redirectTo },
  })

  if (genError) {
    console.error('[request-password-reset] generateLink error status:', genError.status)
    return jsonResponse({ success: true })
  }

  const actionLink: string = linkData?.properties?.action_link ?? ''

  if (!actionLink) {
    console.error('[request-password-reset] action_link absent de la réponse generateLink')
    return jsonResponse({ success: true })
  }

  try {
    const brevoRes = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key':      brevoApiKey,
        'Content-Type': 'application/json',
        'accept':       'application/json',
      },
      body: JSON.stringify({
        sender:      { name: brevoSenderName, email: brevoSender },
        to:          [{ email }],
        subject:     'Réinitialisation de votre mot de passe Brimot Facturation',
        htmlContent: buildResetEmailHtml(actionLink, brevoSenderName),
      }),
    })

    if (!brevoRes.ok) {
      let detail = brevoRes.statusText
      try {
        const errBody = await brevoRes.json()
        detail = errBody?.message ?? errBody?.error ?? detail
      } catch { /* ignore */ }
      console.error('[request-password-reset] Brevo erreur HTTP:', brevoRes.status, detail)
    }
  } catch (err) {
    console.error('[request-password-reset] Brevo requête échouée:', (err as Error).message)
  }

  return jsonResponse({ success: true })
})
