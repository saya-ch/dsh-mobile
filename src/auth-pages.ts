/** Browser-facing pairing and reauthentication pages with language negotiation. */
import { MOBILE_VIEWPORT_CONTENT } from './mobile-viewport.js'
import { BROWSER_PAIRING_CODE } from './browser-pairing-code.js'

export type AuthPageLocale = 'zh' | 'en' | 'it' | 'ja' | 'ko' | 'es' | 'fr' | 'de'

interface AuthPageCopy {
  readonly lang: string
  readonly pairTitle: string
  readonly pairHeading: string
  readonly pairingCode: string
  readonly pairingCodeHint: string
  readonly pairingInstructions: string
  readonly invalidPairingCode: string
  readonly appKeyNotCode: string
  readonly signInCodeNotPairingCode: string
  readonly deviceName: string
  readonly pair: string
  readonly pairing: string
  readonly pairFailed: string
  readonly pairingExpired: string
  readonly pairingLimited: string
  readonly deviceLimit: string
  readonly unavailable: string
  readonly reconnectTitle: string
  readonly reconnectHeading: string
  readonly restoring: string
  readonly noLongerPaired: string
  readonly openPairing: string
}

const COPY: Record<AuthPageLocale, AuthPageCopy> = {
  en: {
    lang: 'en', pairTitle: 'Pair DSH mobile access', pairHeading: 'Pair this device',
    pairingCode: 'Pairing code', deviceName: 'Device name', pair: 'Pair', pairing: 'Pairing…',
    pairingCodeHint: 'Use the 43-character pairing code shown on the computer.',
    pairingInstructions: 'On your computer, open Mobile Access in DSH. Open a pairing window and choose “Copy Mobile pairing code,” then paste the 43-character code here.',
    invalidPairingCode: 'Enter the 43-character pairing code from the current pairing window on the computer.',
    appKeyNotCode: 'This is an Android app key. Use it in the app, or copy the browser pairing code from the computer.',
    signInCodeNotPairingCode: 'This looks like a DSH Web sign-in code. Instead, copy the 43-character pairing code from Mobile Access on your computer.',
    pairFailed: 'Pairing failed. Check the code or generate a new one on the computer.',
    pairingExpired: 'The pairing code is invalid or has expired. Generate a new code on the computer and try again.',
    pairingLimited: 'Too many pairing attempts. Wait a moment and try again.',
    deviceLimit: 'The paired-device limit has been reached. Remove an unused device and generate a new pairing code on the computer.',
    unavailable: 'The computer is unavailable. Check the connection and try again.',
    reconnectTitle: 'Reconnect DSH mobile access', reconnectHeading: 'Reconnect this device',
    restoring: 'Restoring the secure Session…', noLongerPaired: 'This device is no longer paired. On your computer, open Mobile Access in DSH and start a new pairing window, then pair this device again.',
    openPairing: 'Open pairing',
  },
  zh: {
    lang: 'zh-CN', pairTitle: '配对 DSH 移动访问', pairHeading: '配对此设备',
    pairingCode: '配对码', deviceName: '设备名称', pair: '配对', pairing: '正在配对…',
    pairingCodeHint: '请输入电脑端显示的 43 位配对码。',
    pairingInstructions: '在电脑端的 DSH 中打开「移动访问」，开启配对窗口并选择「复制移动配对码」，然后在此粘贴 43 位配对码。',
    invalidPairingCode: '请输入电脑端当前配对窗口中的 43 位配对码。',
    appKeyNotCode: '这是 Android App 密钥。请在 App 中使用，或回到电脑端复制浏览器配对码。',
    signInCodeNotPairingCode: '这看起来是 DSH 网页登录码。请从电脑端的「移动访问」复制 43 位配对码。',
    pairFailed: '配对失败，请检查输入或在电脑端重新生成配对码。',
    pairingExpired: '配对码无效或已过期，请在电脑端重新生成后重试。',
    pairingLimited: '配对尝试过于频繁，请稍后再试。',
    deviceLimit: '已达到配对设备上限，请在电脑端移除不需要的设备后重新生成配对码。',
    unavailable: '电脑当前不可用，请检查连接后重试。',
    reconnectTitle: '重新连接 DSH 移动访问', reconnectHeading: '重新连接此设备',
    restoring: '正在恢复安全会话…', noLongerPaired: '此设备已不在配对列表中。请在电脑端的 DSH 中打开「移动访问」，开启新的配对窗口，然后重新配对此设备。',
    openPairing: '打开配对页面',
  },
  it: {
    lang: 'it-IT', pairTitle: 'Abbina accesso mobile DSH', pairHeading: 'Abbina questo dispositivo',
    pairingCode: 'Codice di abbinamento', deviceName: 'Nome dispositivo', pair: 'Abbina', pairing: 'Abbinamento…',
    pairingCodeHint: 'Usa il codice di abbinamento di 43 caratteri mostrato sul computer.',
    pairingInstructions: 'Sul computer, apri Accesso mobile in DSH. Apri una finestra di abbinamento, scegli «Copia codice di abbinamento mobile» e incolla qui il codice di 43 caratteri.',
    invalidPairingCode: 'Inserisci il codice di 43 caratteri dalla finestra di abbinamento attuale sul computer.',
    appKeyNotCode: 'Questa è una chiave per l’app Android. Usala nell’app oppure copia il codice di abbinamento per il browser dal computer.',
    signInCodeNotPairingCode: 'Sembra un codice di accesso a DSH Web. Copia invece il codice di abbinamento di 43 caratteri da Accesso mobile sul computer.',
    pairFailed: 'Abbinamento non riuscito. Controlla il codice o generane uno nuovo sul computer.',
    pairingExpired: 'Il codice non è valido o è scaduto. Genera un nuovo codice sul computer e riprova.',
    pairingLimited: 'Troppi tentativi di abbinamento. Attendi un momento e riprova.',
    deviceLimit: 'È stato raggiunto il limite di dispositivi abbinati. Rimuovi un dispositivo inutilizzato e genera un nuovo codice sul computer.',
    unavailable: 'Il computer non è disponibile. Controlla la connessione e riprova.',
    reconnectTitle: 'Riconnetti accesso mobile DSH', reconnectHeading: 'Riconnetti questo dispositivo',
    restoring: 'Ripristino della sessione sicura…', noLongerPaired: 'Questo dispositivo non è più abbinato. Sul computer, apri Accesso mobile in DSH, apri una nuova finestra di abbinamento e abbina di nuovo il dispositivo.',
    openPairing: 'Apri abbinamento',
  },
  ja: {
    lang: 'ja-JP', pairTitle: 'DSH モバイルアクセスをペアリング', pairHeading: 'このデバイスをペアリング',
    pairingCode: 'ペアリングコード', deviceName: 'デバイス名', pair: 'ペアリング', pairing: 'ペアリングしています…',
    pairingCodeHint: 'コンピューターに表示されている 43 文字のペアリングコードを使用してください。',
    pairingInstructions: 'コンピューターの DSH で「モバイルアクセス」を開きます。ペアリングウィンドウを開き、「モバイル用ペアリングコードをコピー」を選んで、43 文字のコードをここに貼り付けてください。',
    invalidPairingCode: 'コンピューターの現在のペアリングウィンドウに表示されている 43 文字のペアリングコードを入力してください。',
    appKeyNotCode: 'これは Android アプリ用のキーです。アプリで使用するか、コンピューターからブラウザー用のペアリングコードをコピーしてください。',
    signInCodeNotPairingCode: 'これは DSH Web のサインインコードのようです。コンピューターの「モバイルアクセス」から 43 文字のペアリングコードをコピーしてください。',
    pairFailed: 'ペアリングに失敗しました。コードを確認するか、コンピューターで新しいコードを生成してください。',
    pairingExpired: 'ペアリングコードが無効か、有効期限が切れています。コンピューターで新しいコードを生成して、もう一度お試しください。',
    pairingLimited: 'ペアリングの試行回数が多すぎます。しばらく待ってからもう一度お試しください。',
    deviceLimit: 'ペアリング済みデバイスの上限に達しました。コンピューターで未使用のデバイスを削除し、新しいペアリングコードを生成してください。',
    unavailable: 'コンピューターに接続できません。接続を確認して、もう一度お試しください。',
    reconnectTitle: 'DSH モバイルアクセスを再接続', reconnectHeading: 'このデバイスを再接続',
    restoring: '安全なセッションを復元しています…', noLongerPaired: 'このデバイスはペアリングされていません。コンピューターの DSH で「モバイルアクセス」から新しいペアリングウィンドウを開き、もう一度ペアリングしてください。',
    openPairing: 'ペアリングを開く',
  },
  ko: {
    lang: 'ko-KR', pairTitle: 'DSH 모바일 액세스 페어링', pairHeading: '이 기기 페어링',
    pairingCode: '페어링 코드', deviceName: '기기 이름', pair: '페어링', pairing: '페어링하는 중…',
    pairingCodeHint: '컴퓨터에 표시된 43자리 페어링 코드를 사용하십시오.',
    pairingInstructions: '컴퓨터의 DSH에서 ‘모바일 액세스’를 여세요. 페어링 창을 열고 ‘모바일 페어링 코드 복사’를 선택한 다음 43자리 코드를 여기에 붙여넣으세요.',
    invalidPairingCode: '컴퓨터의 현재 페어링 창에 표시된 43자리 페어링 코드를 입력하십시오.',
    appKeyNotCode: '이것은 Android 앱 키입니다. 앱에서 사용하거나 컴퓨터에서 브라우저용 페어링 코드를 복사하십시오.',
    signInCodeNotPairingCode: 'DSH Web 로그인 코드로 보입니다. 대신 컴퓨터의 ‘모바일 액세스’에서 43자리 페어링 코드를 복사하세요.',
    pairFailed: '페어링에 실패했습니다. 코드를 확인하거나 컴퓨터에서 새 코드를 생성하십시오.',
    pairingExpired: '페어링 코드가 유효하지 않거나 만료되었습니다. 컴퓨터에서 새 코드를 생성한 후 다시 시도하십시오.',
    pairingLimited: '페어링 시도가 너무 많습니다. 잠시 기다린 후 다시 시도하십시오.',
    deviceLimit: '페어링된 기기 한도에 도달했습니다. 컴퓨터에서 사용하지 않는 기기를 제거하고 새 페어링 코드를 생성하십시오.',
    unavailable: '컴퓨터를 사용할 수 없습니다. 연결을 확인한 후 다시 시도하십시오.',
    reconnectTitle: 'DSH 모바일 액세스 다시 연결', reconnectHeading: '이 기기 다시 연결',
    restoring: '보안 세션을 복원하는 중…', noLongerPaired: '이 기기는 더 이상 페어링되어 있지 않습니다. 컴퓨터의 DSH에서 ‘모바일 액세스’를 열고 새 페어링 창을 연 다음 이 기기를 다시 페어링하세요.',
    openPairing: '페어링 열기',
  },
  es: {
    lang: 'es-ES', pairTitle: 'Emparejar el acceso móvil de DSH', pairHeading: 'Empareja este dispositivo',
    pairingCode: 'Código de emparejamiento', deviceName: 'Nombre del dispositivo', pair: 'Empareja', pairing: 'Emparejando…',
    pairingCodeHint: 'Usa el código de emparejamiento de 43 caracteres que se muestra en la computadora.',
    pairingInstructions: 'En la computadora, abre Acceso móvil en DSH. Abre una ventana de emparejamiento, elige «Copiar código de emparejamiento móvil» y pega aquí el código de 43 caracteres.',
    invalidPairingCode: 'Introduce el código de emparejamiento de 43 caracteres de la ventana de emparejamiento actual en la computadora.',
    appKeyNotCode: 'Esta es una clave de la app de Android. Úsala en la app o copia el código de emparejamiento para el navegador desde la computadora.',
    signInCodeNotPairingCode: 'Parece un código de inicio de sesión de DSH Web. En su lugar, copia el código de emparejamiento de 43 caracteres desde Acceso móvil en la computadora.',
    pairFailed: 'No se pudo emparejar. Comprueba el código o genera uno nuevo en la computadora.',
    pairingExpired: 'El código de emparejamiento no es válido o ha caducado. Genera un código nuevo en la computadora y reintenta.',
    pairingLimited: 'Demasiados intentos de emparejamiento. Espera un momento y reintenta.',
    deviceLimit: 'Se alcanzó el límite de dispositivos emparejados. Elimina un dispositivo que no uses y genera un nuevo código de emparejamiento en la computadora.',
    unavailable: 'La computadora no está disponible. Comprueba la conexión y reintenta.',
    reconnectTitle: 'Reconectar el acceso móvil de DSH', reconnectHeading: 'Reconecta este dispositivo',
    restoring: 'Restaurando la sesión segura…', noLongerPaired: 'Este dispositivo ya no está emparejado. En la computadora, abre Acceso móvil en DSH, inicia una nueva ventana de emparejamiento y vuelve a emparejar este dispositivo.',
    openPairing: 'Abre el emparejamiento',
  },
  fr: {
    lang: 'fr-FR', pairTitle: 'Appairer l’accès mobile DSH', pairHeading: 'Appairer cet appareil',
    pairingCode: 'Code d’appairage', deviceName: 'Nom de l’appareil', pair: 'Appairer', pairing: 'Appairage…',
    pairingCodeHint: 'Utiliser le code d’appairage de 43 caractères affiché sur l’ordinateur.',
    pairingInstructions: 'Sur l’ordinateur, ouvrez Accès mobile dans DSH. Ouvrez une fenêtre d’appairage, choisissez « Copier le code d’appairage mobile », puis collez ici le code de 43 caractères.',
    invalidPairingCode: 'Saisir le code d’appairage de 43 caractères de la fenêtre d’appairage actuelle sur l’ordinateur.',
    appKeyNotCode: 'Il s’agit d’une clé de l’app Android. L’utiliser dans l’app ou copier le code d’appairage pour le navigateur depuis l’ordinateur.',
    signInCodeNotPairingCode: 'Ce code ressemble à un code de connexion à DSH Web. Copiez plutôt le code d’appairage de 43 caractères dans Accès mobile sur l’ordinateur.',
    pairFailed: 'Échec de l’appairage. Vérifier le code ou en générer un nouveau sur l’ordinateur.',
    pairingExpired: 'Le code d’appairage n’est pas valide ou a expiré. Générer un nouveau code sur l’ordinateur, puis réessayer.',
    pairingLimited: 'Trop de tentatives d’appairage. Patienter un instant, puis réessayer.',
    deviceLimit: 'La limite d’appareils appairés est atteinte. Supprimer un appareil inutilisé et générer un nouveau code d’appairage sur l’ordinateur.',
    unavailable: 'L’ordinateur n’est pas disponible. Vérifier la connexion, puis réessayer.',
    reconnectTitle: 'Reconnecter l’accès mobile DSH', reconnectHeading: 'Reconnecter cet appareil',
    restoring: 'Restauration de la session sécurisée…', noLongerPaired: 'Cet appareil n’est plus appairé. Sur l’ordinateur, ouvrez Accès mobile dans DSH, ouvrez une nouvelle fenêtre d’appairage et appairez de nouveau cet appareil.',
    openPairing: 'Ouvrir l’appairage',
  },
  de: {
    lang: 'de-DE', pairTitle: 'DSH-Mobilzugriff koppeln', pairHeading: 'Dieses Gerät koppeln',
    pairingCode: 'Kopplungscode', deviceName: 'Gerätename', pair: 'Koppeln', pairing: 'Kopplung läuft…',
    pairingCodeHint: 'Den auf dem Computer angezeigten 43-stelligen Kopplungscode verwenden.',
    pairingInstructions: 'Öffnen Sie auf Ihrem Computer in DSH den Bereich „Mobiler Zugriff“. Öffnen Sie ein Kopplungsfenster, wählen Sie „Mobilen Kopplungscode kopieren“ und fügen Sie den 43-stelligen Code hier ein.',
    invalidPairingCode: 'Den 43-stelligen Kopplungscode aus dem aktuellen Kopplungsfenster auf dem Computer eingeben.',
    appKeyNotCode: 'Dies ist ein Schlüssel der Android-App. Diesen in der App verwenden oder den Kopplungscode für den Browser vom Computer kopieren.',
    signInCodeNotPairingCode: 'Das sieht nach einem Anmeldecode für DSH Web aus. Kopieren Sie stattdessen den 43-stelligen Kopplungscode aus „Mobiler Zugriff“ auf Ihrem Computer.',
    pairFailed: 'Kopplung fehlgeschlagen. Prüfen Sie den Code oder erzeugen Sie auf dem Computer einen neuen.',
    pairingExpired: 'Der Kopplungscode ist ungültig oder abgelaufen. Erzeugen Sie auf dem Computer einen neuen Code und versuchen Sie es erneut.',
    pairingLimited: 'Zu viele Kopplungsversuche. Warten Sie einen Moment und versuchen Sie es erneut.',
    deviceLimit: 'Das Limit gekoppelter Geräte ist erreicht. Entfernen Sie ein ungenutztes Gerät und erzeugen Sie auf dem Computer einen neuen Kopplungscode.',
    unavailable: 'Der Computer ist nicht verfügbar. Prüfen Sie die Verbindung und versuchen Sie es erneut.',
    reconnectTitle: 'DSH-Mobilzugriff erneut verbinden', reconnectHeading: 'Dieses Gerät erneut verbinden',
    restoring: 'Sichere Sitzung wird wiederhergestellt…', noLongerPaired: 'Dieses Gerät ist nicht mehr gekoppelt. Öffnen Sie auf Ihrem Computer in DSH den Bereich „Mobiler Zugriff“, starten Sie ein neues Kopplungsfenster und koppeln Sie dieses Gerät erneut.',
    openPairing: 'Kopplung öffnen',
  },
}

/** Choose Chinese, Japanese, Korean, Italian, Spanish, French, German, or English from an HTTP Accept-Language header. */
export function resolveAuthPageLocale(header: string | undefined): AuthPageLocale {
  const values = header?.split(',').map((value, index) => {
    const [language, ...parameters] = value.split(';')
    const quality = parameters.find(parameter => parameter.trim().toLowerCase().startsWith('q='))
    const parsedQuality = quality === undefined ? 1 : Number(quality.trim().slice(2))
    return {
      language: language?.trim().toLowerCase() ?? '',
      quality: Number.isFinite(parsedQuality) ? Math.max(0, Math.min(1, parsedQuality)) : 0,
      index,
    }
  }).filter(value => value.quality > 0).sort((left, right) => right.quality - left.quality || left.index - right.index).map(value => value.language) ?? []
  for (const value of values) {
    if (value.startsWith('zh')) return 'zh'
    if (value.startsWith('it')) return 'it'
    if (value.startsWith('ja')) return 'ja'
    if (value.startsWith('ko')) return 'ko'
    if (value.startsWith('es')) return 'es'
    if (value.startsWith('fr')) return 'fr'
    if (value.startsWith('de')) return 'de'
    if (value.startsWith('en')) return 'en'
  }
  return 'en'
}

/**
 * The shared authentication card.
 *
 * One string because the page is served standalone: it cannot rely on the panel's
 * stylesheet, and a phone reaches it before any of that has loaded. Colours are declared
 * once under `color-scheme: light dark` so the system preference decides, rather than
 * shipping a white page to a dark phone.
 */
const AUTH_PAGE_STYLES = `:root{color-scheme:light dark;--bg:#eef1f8;--card:#fff;--text:#141922;--muted:#5b6478;--line:#dde3ef;--field-line:#8b95aa;--accent:#3b5bff;--on-accent:#fff;--err:#c02638}
@media (prefers-color-scheme:dark){:root{--bg:#0b0e14;--card:#151a23;--text:#e9edf6;--muted:#98a2b8;--line:#252d3b;--field-line:#69768e;--accent:#6d86ff;--on-accent:#0b0e14;--err:#ff8b9c}}
*,*::before,*::after{box-sizing:border-box}
body{margin:0;min-height:100vh;min-height:100dvh;display:flex;background:var(--bg);color:var(--text);font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",system-ui,sans-serif;-webkit-text-size-adjust:100%;padding:calc(16px + env(safe-area-inset-top,0px)) calc(16px + env(safe-area-inset-right,0px)) calc(16px + env(safe-area-inset-bottom,0px)) calc(16px + env(safe-area-inset-left,0px))}
main{margin:auto;width:100%;max-width:420px;background:var(--card);border:1px solid var(--line);border-radius:20px;padding:clamp(16px,5vw,26px);box-shadow:0 16px 44px -26px #0e16303d;overflow-wrap:anywhere}
h1{margin:0 0 12px;font-size:1.375rem;line-height:1.25;letter-spacing:-.01em}
.guidance{margin:0 0 18px;color:var(--muted)}
#login-progress{margin:0;color:var(--muted)}
.field{margin-bottom:16px}
label{display:block;font-size:.875rem;font-weight:600;margin-bottom:7px}
input,select,textarea{width:100%;font:inherit;font-size:16px;padding:12px 13px;border-radius:12px;border:1px solid var(--field-line);background:transparent;color:inherit;appearance:none}
:is(input,button,a):focus-visible{outline:2px solid var(--accent);outline-offset:3px;border-color:var(--accent)}
input[aria-invalid="true"],input:focus-visible[aria-invalid="true"]{border-color:var(--err)}
#pair-token{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:.01em}input::placeholder{color:var(--muted);opacity:1}
button,.action-link{display:flex;align-items:center;justify-content:center;width:100%;font:inherit;font-weight:600;min-height:48px;padding:12px;border:1px solid transparent;border-radius:12px;background:var(--accent);color:var(--on-accent);text-align:center;cursor:pointer}
@media (forced-colors:active){:is(input,button,a):focus-visible{outline:2px solid Highlight}button,.action-link{border-color:ButtonText}}
button:disabled{opacity:.55;cursor:default}
output{display:block;font-size:.875rem;line-height:1.45;color:var(--muted)}
output:not(:empty){margin-top:8px}
output[data-state="error"]{color:var(--err)}
@media (prefers-reduced-motion:no-preference){button{transition:opacity .15s ease}}`

/**
 * Escape a value for use inside a double-quoted attribute.
 *
 * The device description is a fixed vocabulary rather than free text, but it reaches HTML
 * through a value the request supplied, so it is treated as untrusted regardless.
 */
function escapeAttribute(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
}

/** Render the browser pairing form without reflecting request data into HTML. */
export function renderPairPage(locale: AuthPageLocale, client?: string): string {
  const copy = COPY[locale]
  // The name is prefilled so the stored label is something the person recognised on the
  // screen, not a default. It comes from the request's user-agent, already reduced to a
  // fixed set of words by `describeClient`, and is escaped anyway because it lands in an
  // attribute.
  const presets = client === undefined || client === '' ? '' : ` value="${escapeAttribute(client)}"`
  return `<!doctype html>
<html lang="${copy.lang}">
<meta charset="utf-8">
<meta name="viewport" content="${MOBILE_VIEWPORT_CONTENT}">
<meta name="color-scheme" content="light dark">
<title>${copy.pairTitle}</title>
<style>${AUTH_PAGE_STYLES}</style>
<main>
  <h1>${copy.pairHeading}</h1>
  <p id="pair-token-hint" class="guidance">${copy.pairingInstructions}</p>
  <form id="pair-form">
    <div class="field">
      <label for="pair-token">${copy.pairingCode}</label>
      <input id="pair-token" autocomplete="one-time-code" autocapitalize="off" spellcheck="false" aria-describedby="pair-token-hint pair-status" placeholder="${escapeAttribute(copy.pairingCodeHint)}" required>
      <output id="pair-status" aria-live="polite" aria-atomic="true" for="pair-token"></output>
    </div>
    <div class="field">
      <label for="device-label">${copy.deviceName}</label>
      <input id="device-label" maxlength="64" autocomplete="off"${presets}>
    </div>
    <button type="submit">${copy.pair}</button>
  </form>
</main>
<script src="/mobile-access/pair.js" defer></script>
</html>
`
}

/** Render the pairing form script with locale-owned status messages. */
export function renderPairScript(locale: AuthPageLocale): string {
  const copy = COPY[locale]
  return `(() => {
  const form = document.getElementById('pair-form')
  const token = document.getElementById('pair-token')
  const label = document.getElementById('device-label')
  const status = document.getElementById('pair-status')
  const submit = form.querySelector('button[type="submit"]')
  let submitting = false
  const fragment = new URLSearchParams(location.hash.slice(1))
  const supplied = fragment.get('token')
  history.replaceState(null, '', location.pathname)
  if (supplied) token.value = supplied
  token.addEventListener('input', () => {
    token.removeAttribute('aria-invalid')
    if (!submitting) { delete status.dataset.state; status.value = '' }
  })
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (submitting) return
    const code = token.value.trim()
    token.removeAttribute('aria-invalid')
    if (!${BROWSER_PAIRING_CODE}.test(code)) {
      status.dataset.state = 'error'
      status.value = /^dsh[12]\\./u.test(code)
        ? ${JSON.stringify(copy.appKeyNotCode)}
        : /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}[ -]?[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/i.test(code)
          ? ${JSON.stringify(copy.signInCodeNotPairingCode)} : ${JSON.stringify(copy.invalidPairingCode)}
      token.setAttribute('aria-invalid', 'true')
      token.focus()
      return
    }
    submitting = true
    submit.disabled = true
    delete status.dataset.state
    status.value = ${JSON.stringify(copy.pairing)}
    try {
      const response = await fetch('/mobile-access/auth/pair', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: code, label: label.value || undefined }),
      })
      if (!response.ok) {
        if (token.value.trim() !== code) { status.value = ''; return }
        status.dataset.state = 'error'
        status.value = response.status === 401 ? ${JSON.stringify(copy.pairingExpired)}
          : response.status === 429 ? ${JSON.stringify(copy.pairingLimited)}
          : response.status === 409 ? ${JSON.stringify(copy.deviceLimit)}
          : response.status >= 500 ? ${JSON.stringify(copy.unavailable)}
          : ${JSON.stringify(copy.pairFailed)}
        if (response.status === 401) token.setAttribute('aria-invalid', 'true')
        return
      }
      location.replace('/')
    } catch {
      status.value = token.value.trim() === code ? ${JSON.stringify(copy.unavailable)} : ''
    } finally {
      submitting = false
      submit.disabled = false
    }
  })
})()
`
}

/** Render the browser reauthentication page. */
export function renderLoginPage(locale: AuthPageLocale): string {
  const copy = COPY[locale]
  return `<!doctype html>
<html lang="${copy.lang}">
<meta charset="utf-8">
<meta name="viewport" content="${MOBILE_VIEWPORT_CONTENT}">
<meta name="color-scheme" content="light dark">
<title>${copy.reconnectTitle}</title>
<style>${AUTH_PAGE_STYLES}</style>
<main>
  <h1>${copy.reconnectHeading}</h1>
  <div aria-live="polite" aria-atomic="true">
    <p id="login-progress">${copy.restoring}</p>
    <section id="login-failed" hidden>
      <p class="guidance">${copy.noLongerPaired}</p>
      <a href="/mobile-access/pair" class="action-link">${copy.openPairing}</a>
    </section>
  </div>
</main>
<script src="/mobile-access/login.js" defer></script>
</html>
`
}

/** Render the reauthentication script with locale-owned failure text. */
export function renderLoginScript(locale: AuthPageLocale): string {
  const copy = COPY[locale]
  return `(() => {
  const candidate = new URL(location.href).searchParams.get('return')
  let returnPath = '/'
  if (candidate && candidate.startsWith('/')) {
    try {
      const resolved = new URL(candidate, location.origin)
      const pathname = decodeURIComponent(resolved.pathname)
      if (resolved.origin === location.origin && pathname !== '/mobile-access'
        && !pathname.startsWith('/mobile-access/') && !pathname.includes('\\\\')) {
        returnPath = resolved.pathname + resolved.search + resolved.hash
      }
    } catch {
      // Malformed untrusted return targets keep the safe root default.
    }
  }
  fetch('/mobile-access/auth/renew', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  }).then((response) => {
    if (response.ok) {
      location.replace(returnPath)
      return
    }
    document.getElementById('login-progress').hidden = true
    document.getElementById('login-failed').hidden = false
  }).catch(() => {
    document.getElementById('login-progress').textContent = ${JSON.stringify(copy.unavailable)}
  })
})()
`
}
