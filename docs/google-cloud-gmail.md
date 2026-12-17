# Configurar Gmail (Google Cloud) — solo borradores

La app crea **borradores** en la cuenta Gmail del docente. Nunca envía: no usa `messages.send` ni `drafts.send` y pide solo `https://www.googleapis.com/auth/gmail.compose` (más `openid email` para mostrar qué cuenta quedó conectada).

## 1. Proyecto y API

1. <https://console.cloud.google.com/> → crear un proyecto (p. ej. "ERP Compras taller").
2. APIs y servicios → Biblioteca → **Gmail API** → Habilitar.

## 2. Pantalla de consentimiento (Google Auth Platform)

1. Branding: nombre de la app, email de soporte, email de contacto del desarrollador.
2. Público:
   - **Interno** (si el proyecto pertenece a una organización de Google Workspace y la cuenta del docente es de ese dominio): no hay "Usuarios de prueba", puede autorizar cualquier cuenta de la organización, el token no vence a los 7 días y no aparece el aviso de "app no verificada". Es la opción recomendada cuando aplica.
   - **Externo** (cuentas @gmail.com personales): estado de publicación **Prueba** y, en **Usuarios de prueba**, agregar la cuenta Gmail del docente. Solo esos usuarios pueden autorizar y los tokens vencen a los 7 días: si pasa, "Reconectar" en `/configuracion`.
3. Acceso a datos → Agregar scopes → `openid`, `.../auth/userinfo.email` y `.../auth/gmail.compose`. Es un scope restringido: para uso propio en Testing no hace falta verificación.

## 3. Cliente OAuth

1. Clientes → Crear cliente → tipo **Aplicación web**.
2. URIs de redirección autorizados (exactos, sin barra final):
   - `http://localhost:3000/api/gmail/callback`
   - `https://<dominio-de-producción>/api/gmail/callback`
3. Copiar el ID y el secreto **directamente** a `.env.local` y a Vercel (`GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`). No pegarlos en chats ni commits.

## 4. Variables del servidor

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"   # GMAIL_TOKEN_ENCRYPTION_KEY
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))" # APP_SIGNING_SECRET
```

También `GMAIL_TOKEN_ENCRYPTION_KEY_ID=k1`, `APP_BASE_URL` y, si difiere, `GOOGLE_OAUTH_REDIRECT_URI`. La conexión requiere además `SUPABASE_SECRET_KEY`: el refresh token se guarda cifrado (AES-256-GCM) en `pwa_erp_private.gmail_credentials`, que no es accesible por la Data API.

## 5. Conectar

`/configuracion` → "Conectar Gmail" → elegir la cuenta de prueba → aceptar. La app valida `state` (cookie firmada, 10 min) y PKCE, exige que se haya otorgado `gmail.compose` y un refresh token. "Desconectar" borra la credencial guardada; para revocar también en Google: <https://myaccount.google.com/permissions>.

## Problemas frecuentes

| Mensaje | Causa |
|---|---|
| `redirect_uri_mismatch` | El URI de la app no coincide exactamente con el del cliente OAuth. |
| `access_denied` / "app no verificada" | La cuenta no está en Usuarios de prueba. |
| "No se otorgó el permiso gmail.compose" | Se destildó el permiso en la pantalla de Google: reconectar y aceptarlo. |
| "Google no entregó refresh token" | Revocar el acceso en la cuenta de Google y reconectar. |
| `invalid_grant` al crear un borrador | Token vencido (7 días en Testing) o revocado: "Reconectar". |
