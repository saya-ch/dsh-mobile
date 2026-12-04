import { createElement, useSyncExternalStore } from 'react'
import type { MobilePushController, MobilePushSnapshot } from './client.js'
import type { PushPreferences } from './contracts.js'
import { requirePublicMobilePushSwitch, type MobilePushSwitchComponent } from './switch-component.js'
import type { MobileControlLocale } from '../client-messages.js'

export const MOBILE_PUSH_SETTINGS_ORDER = 120
export interface MobilePushSettingsProps { readonly controller: MobilePushController; readonly locale: MobileControlLocale; readonly switchComponent?: MobilePushSwitchComponent }
export const MOBILE_PUSH_SETTINGS_COPY = {
  en: { title: 'Web push notifications', desc: 'Receive notifications when this page is closed. Disable stops sends but keeps the browser subscription so it can be reused safely.', permission: { granted: 'System permission: granted. A reinstalled Home Screen app can inherit this site-level grant.', default: 'System permission: not decided.', denied: 'System permission: blocked.', unknown: 'System permission: unavailable.' }, enable: 'Enable', disable: 'Disable', test: 'Send test', testBusy: 'Sending…', accepted: 'Accepted by the push provider; lock-screen delivery is not confirmed.', install: 'Add this site to your Home Screen to enable push.', denied: 'Notifications are blocked in browser settings.', unsupported: 'Web push is not supported by this browser or setup, so notifications cannot be turned on here.', error: 'Could not update push settings. Try again.', testFailed: 'The test notification could not be sent. Your notification settings are unchanged.', testRateLimited: 'Too many test notifications; wait a moment before trying again.', conflict: 'This device already has a push subscription for an earlier server key, so enabling cannot complete. Retrying will not fix this; the server operator must check the push key state first.', busy: 'Working…', categories: ['Questions', 'Plans', 'Approvals', 'Responses', 'Goals', 'Failures'] },
  zh: { title: '网页推送通知', desc: '关闭此页面后仍可接收通知。停用会停止发送，但保留浏览器订阅，便于安全地重新启用。', permission: { granted: '系统权限：已允许。重新安装的主屏幕 App 可能继承站点级授权。', default: '系统权限：尚未选择。', denied: '系统权限：已阻止。', unknown: '系统权限：不可读取。' }, enable: '启用', disable: '停用', test: '发送测试', testBusy: '发送中…', accepted: '推送服务商已接受；不代表锁屏一定送达。', install: '请将此网站添加到主屏幕以启用推送。', denied: '浏览器设置已阻止通知。', unsupported: '此浏览器或当前环境不支持网页推送，因此无法在这里开启通知。', error: '无法更新推送设置，请重试。', testFailed: '测试通知未能发送。通知设置保持不变。', testRateLimited: '测试通知发送过于频繁，请稍后再试。', conflict: '此设备已存在与旧服务器密钥绑定的推送订阅，因此无法完成启用。重试无法解决；请先由服务器管理员检查推送密钥状态。', busy: '处理中…', categories: ['问题', '计划', '审批', '回复', '目标', '失败'] },
  it: { title: 'Notifiche Web push', desc: 'Ricevi notifiche quando la pagina è chiusa. La disattivazione interrompe gli invii ma conserva l’iscrizione del browser per poterla riutilizzare.', permission: { granted: 'Permesso di sistema: concesso. Una Web App reinstallata può ereditare questa autorizzazione del sito.', default: 'Permesso di sistema: non ancora scelto.', denied: 'Permesso di sistema: bloccato.', unknown: 'Permesso di sistema: non disponibile.' }, enable: 'Attiva', disable: 'Disattiva', test: 'Invia test', testBusy: 'Invio…', accepted: 'Accettata dal provider; la consegna sulla schermata di blocco non è confermata.', install: 'Aggiungi il sito alla schermata Home per attivare il push.', denied: 'Le notifiche sono bloccate nelle impostazioni del browser.', unsupported: 'Questo browser o questa configurazione non supporta il Web push, quindi qui non è possibile attivare le notifiche.', error: 'Impossibile aggiornare le impostazioni push. Riprova.', testFailed: 'Impossibile inviare la notifica di test. Le impostazioni delle notifiche restano invariate.', testRateLimited: 'Troppe notifiche di test; attendi qualche istante prima di riprovare.', conflict: 'Questo dispositivo ha già una sottoscrizione push associata a una chiave server precedente, quindi l’attivazione non può completarsi. Riprovare non risolve il problema; l’operatore del server deve prima controllare lo stato della chiave push.', busy: 'Operazione…', categories: ['Domande', 'Piani', 'Approvazioni', 'Risposte', 'Obiettivi', 'Errori'] },
  ja: { title: 'Web プッシュ通知', desc: 'このページを閉じても通知を受け取れます。無効にすると送信は停止しますが、ブラウザの購読は安全に再利用できるよう保持されます。', permission: { granted: 'システム権限：許可済み。ホーム画面のアプリを再インストールすると、このサイト単位の許可が引き継がれる場合があります。', default: 'システム権限：未選択です。', denied: 'システム権限：ブロックされています。', unknown: 'システム権限：取得できません。' }, enable: '有効にする', disable: '無効にする', test: 'テスト送信', testBusy: '送信中…', accepted: 'プッシュ提供元は受け付けました。ロック画面への到達は確認されていません。', install: 'プッシュを有効にするには、このサイトをホーム画面に追加してください。', denied: 'ブラウザの設定で通知がブロックされています。', unsupported: 'このブラウザまたはこの環境は Web プッシュに対応していないため、ここでは通知を有効にできません。', error: 'プッシュ設定を更新できませんでした。もう一度お試しください。', testFailed: 'テスト通知を送信できませんでした。通知設定は変更されていません。', testRateLimited: 'テスト通知の送信が多すぎます。しばらく待ってからもう一度お試しください。', conflict: 'このデバイスには以前のサーバーキーに紐づくプッシュ購読が既にあるため、有効化を完了できません。再試行しても解決しません。まずサーバー管理者がプッシュキーの状態を確認してください。', busy: '処理中…', categories: ['質問', '計画', '承認', '応答', '目標', '失敗'] },
  ko: { title: '웹 푸시 알림', desc: '이 페이지를 닫아도 알림을 받을 수 있습니다. 비활성화하면 전송은 중단되지만 브라우저 구독은 안전하게 다시 사용할 수 있도록 유지됩니다.', permission: { granted: '시스템 권한: 허용됨. 홈 화면 앱을 다시 설치하면 이 사이트 수준 허용이 승계될 수 있습니다.', default: '시스템 권한: 아직 선택되지 않았습니다.', denied: '시스템 권한: 차단됨.', unknown: '시스템 권한: 읽을 수 없습니다.' }, enable: '사용', disable: '사용 안 함', test: '테스트 보내기', testBusy: '보내는 중…', accepted: '푸시 제공자가 수락했습니다. 잠금 화면 도달은 확인되지 않았습니다.', install: '푸시를 사용하려면 이 사이트를 홈 화면에 추가하세요.', denied: '브라우저 설정에서 알림이 차단되었습니다.', unsupported: '이 브라우저 또는 이 환경에서는 웹 푸시를 지원하지 않으므로 여기에서 알림을 켤 수 없습니다.', error: '푸시 설정을 업데이트할 수 없습니다. 다시 시도하세요.', testFailed: '테스트 알림을 보내지 못했습니다. 알림 설정은 변경되지 않았습니다.', testRateLimited: '테스트 알림을 너무 많이 보냈습니다. 잠시 후 다시 시도하세요.', conflict: '이 기기에 이전 서버 키와 연결된 푸시 구독이 이미 있어 활성화를 완료할 수 없습니다. 다시 시도해도 해결되지 않으며, 먼저 서버 관리자가 푸시 키 상태를 확인해야 합니다.', busy: '처리 중…', categories: ['질문', '계획', '승인', '응답', '목표', '실패'] },
  es: { title: 'Notificaciones push web', desc: 'Recibe notificaciones aunque cierres esta página. Al desactivar se detienen los envíos, pero se conserva la suscripción del navegador para reutilizarla de forma segura.', permission: { granted: 'Permiso del sistema: concedido. Una app reinstalada en la pantalla de inicio puede heredar esta autorización del sitio.', default: 'Permiso del sistema: sin decidir.', denied: 'Permiso del sistema: bloqueado.', unknown: 'Permiso del sistema: no disponible.' }, enable: 'Activar', disable: 'Desactivar', test: 'Enviar prueba', testBusy: 'Enviando…', accepted: 'El proveedor de push la aceptó; no se confirma la entrega en la pantalla de bloqueo.', install: 'Agrega este sitio a la pantalla de inicio para activar las notificaciones push.', denied: 'Las notificaciones están bloqueadas en la configuración del navegador.', unsupported: 'Este navegador o esta configuración no admiten las notificaciones push web, así que aquí no se pueden activar.', error: 'No se pudo actualizar la configuración de notificaciones push. Inténtalo de nuevo.', testFailed: 'No se pudo enviar la notificación de prueba. Tu configuración de notificaciones no cambió.', testRateLimited: 'Demasiadas notificaciones de prueba; espera un momento antes de volver a intentarlo.', conflict: 'Este dispositivo ya tiene una suscripción push asociada a una clave de servidor anterior, así que la activación no puede completarse. Reintentar no lo soluciona; el operador del servidor debe revisar primero el estado de la clave push.', busy: 'Procesando…', categories: ['Preguntas', 'Planes', 'Aprobaciones', 'Respuestas', 'Objetivos', 'Errores'] },
  fr: { title: 'Notifications push web', desc: 'Recevoir des notifications même lorsque cette page est fermée. La désactivation arrête les envois mais conserve l’abonnement du navigateur afin qu’il puisse être réutilisé en toute sécurité.', permission: { granted: 'Autorisation système : accordée. Une appli réinstallée sur l’écran d’accueil peut hériter de cette autorisation au niveau du site.', default: 'Autorisation système : non choisie.', denied: 'Autorisation système : bloquée.', unknown: 'Autorisation système : indisponible.' }, enable: 'Activer', disable: 'Désactiver', test: 'Envoyer un test', testBusy: 'Envoi…', accepted: 'Acceptée par le fournisseur push ; la livraison sur l’écran de verrouillage n’est pas confirmée.', install: 'Ajouter ce site à l’écran d’accueil pour activer le push.', denied: 'Les notifications sont bloquées dans les paramètres du navigateur.', unsupported: 'Ce navigateur ou cette configuration ne prend pas en charge le push web ; les notifications ne peuvent donc pas être activées ici.', error: 'Impossible de mettre à jour les paramètres push. Réessayer.', testFailed: 'La notification de test n’a pas pu être envoyée. Vos paramètres de notification restent inchangés.', testRateLimited: 'Trop de notifications de test ; attendez un instant avant de réessayer.', conflict: 'Cet appareil possède déjà un abonnement push lié à une ancienne clé serveur, l’activation ne peut donc pas aboutir. Réessayer n’y changera rien ; l’opérateur du serveur doit d’abord vérifier l’état de la clé push.', busy: 'Traitement…', categories: ['Questions', 'Plans', 'Approbations', 'Réponses', 'Objectifs', 'Échecs'] },
  de: { title: 'Web-Push-Benachrichtigungen', desc: 'Benachrichtigungen erhalten, auch wenn diese Seite geschlossen ist. Beim Deaktivieren werden keine Sendungen mehr ausgelöst, aber das Browser-Abonnement bleibt erhalten, damit es sicher wiederverwendet werden kann.', permission: { granted: 'Systemberechtigung: erteilt. Eine neu installierte Startbildschirm-App kann diese Freigabe auf Website-Ebene übernehmen.', default: 'Systemberechtigung: noch nicht entschieden.', denied: 'Systemberechtigung: blockiert.', unknown: 'Systemberechtigung: nicht verfügbar.' }, enable: 'Aktivieren', disable: 'Deaktivieren', test: 'Test senden', testBusy: 'Wird gesendet…', accepted: 'Vom Push-Anbieter angenommen; die Zustellung auf dem Sperrbildschirm ist nicht bestätigt.', install: 'Fügen Sie diese Website dem Startbildschirm hinzu, um Push zu aktivieren.', denied: 'Benachrichtigungen sind in den Browsereinstellungen blockiert.', unsupported: 'Dieser Browser bzw. diese Umgebung unterstützt Web-Push nicht; Benachrichtigungen lassen sich hier daher nicht aktivieren.', error: 'Die Push-Einstellungen konnten nicht aktualisiert werden. Versuchen Sie es erneut.', testFailed: 'Die Testbenachrichtigung konnte nicht gesendet werden. Ihre Benachrichtigungseinstellungen bleiben unverändert.', testRateLimited: 'Zu viele Testbenachrichtigungen; warten Sie einen Moment, bevor Sie es erneut versuchen.', conflict: 'Auf diesem Gerät besteht bereits ein Push-Abonnement für einen früheren Serverschlüssel, daher kann die Aktivierung nicht abgeschlossen werden. Ein erneuter Versuch hilft nicht; der Serverbetreiber muss zuerst den Zustand des Push-Schlüssels prüfen.', busy: 'Wird verarbeitet…', categories: ['Fragen', 'Pläne', 'Genehmigungen', 'Antworten', 'Ziele', 'Fehler'] },
} as const
const KEYS = ['question', 'plan', 'approval', 'response', 'goal', 'failure'] as const
function message(snapshot: MobilePushSnapshot, copy: (typeof MOBILE_PUSH_SETTINGS_COPY)[keyof typeof MOBILE_PUSH_SETTINGS_COPY]): string {
  if (snapshot.state === 'install') return copy.install
  if (snapshot.state === 'denied') return copy.denied
  if (snapshot.state === 'unsupported') return copy.unsupported
  if (snapshot.state === 'enabled' && snapshot.error === 'push.test.accepted') return copy.accepted
  if (snapshot.state === 'enabled' && snapshot.error === 'push.test.rateLimited') return copy.testRateLimited
  if (snapshot.state === 'enabled' && snapshot.error === 'push.test.failed') return copy.testFailed
  if (snapshot.state === 'failed' && snapshot.error === 'push.error.subscriptionConflict') return copy.conflict
  return snapshot.state === 'failed' ? copy.error : copy.desc
}
/**
 * Browser-only settings row; mounting it never requests permission or creates a subscription.
 *
 * Always returns a row: an `unsupported` snapshot has no usable capability, so it renders a
 * read-only explanation (title plus the reason) with no Switch, button or category control —
 * hiding the whole row left affected browsers with no hint that the feature exists.
 */
export function MobilePushSettings({ controller, locale, switchComponent }: MobilePushSettingsProps): ReturnType<typeof createElement> {
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const copy = MOBILE_PUSH_SETTINGS_COPY[locale]
  const lang = locale === 'zh' ? 'zh-CN' : locale
  if (snapshot.state === 'unsupported') {
    // No capability means no honest control: never paint a Switch or action that cannot work.
    // `preferences` may still be present (host push disabled), which is why this branch is
    // decided by state alone and never renders the category group.
    return createElement('div', { className: 'dsh-mobile-settings_row', lang },
      // No trailing control in this row, so the text column takes the full width instead of
      // reserving the 48px selector gutter the shared row style normally leaves.
      createElement('div', { className: 'dsh-mobile-settings_rowText', style: { paddingRight: 0 } },
        createElement('div', { className: 'dsh-mobile-settings_title' }, copy.title),
        createElement('div', { className: 'dsh-mobile-settings_desc', 'aria-live': 'polite' }, message(snapshot, copy)),
      ),
    )
  }
  const prefs = snapshot.preferences
  // Actual public DSH Switch, provided by the shell module loader at render time (or
  // injected by an owning fixture); without it the category controls are withdrawn
  // rather than replaced with a painted approximation.
  const Switch = switchComponent ?? requirePublicMobilePushSwitch()
  const permission = typeof Notification === 'undefined' ? 'unknown' : Notification.permission
  const toggle = (key: typeof KEYS[number], checked: boolean): void => {
    if (!prefs) return
    void controller.updatePreferences({ ...prefs, [key]: checked } as PushPreferences)
  }
  // Keep this multi-row section independent of the shell's legacy settings
  // markers: the native category Switches need the full width, with actions below.
  return createElement('div', { className: 'dsh-mobile-settings_row', style: { flexDirection: 'column', alignItems: 'stretch', gap: 12 }, lang },
    createElement('div', { className: 'dsh-mobile-settings_rowText', style: { paddingRight: 0 } },
      createElement('div', { className: 'dsh-mobile-settings_title' }, copy.title),
      createElement('div', { className: 'dsh-mobile-settings_desc', 'aria-live': 'polite' }, message(snapshot, copy)),
      createElement('div', { className: 'dsh-mobile-settings_desc' }, copy.permission[permission]),
      prefs && Switch !== undefined ? createElement('div', { className: 'dsh-mobile-push-categories' }, ...KEYS.map((key, index) => {
        const name = copy.categories[index]
        if (name === undefined) return null
        return createElement('label', { key, className: 'dsh-mobile-push-category' },
          createElement('span', { className: 'dsh-mobile-push-categoryName' }, name),
          createElement(Switch, { checked: prefs[key], label: name, onChange: (next: boolean): void => { toggle(key, next) } }))
      })) : null,
    ),
    createElement('div', { className: 'dsh-mobile-push-actions', style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
      snapshot.state === 'enabled' ? createElement('button', { type: 'button', className: 'dsh-mobile-settings_selector', disabled: snapshot.testInFlight === true, 'aria-busy': snapshot.testInFlight === true ? 'true' : undefined, onClick: () => void controller.sendTest() }, snapshot.testInFlight ? copy.testBusy : copy.test) : null,
      snapshot.state === 'enabled' || snapshot.state === 'suspended' ? createElement('button', { type: 'button', className: 'dsh-mobile-settings_selector', onClick: () => void controller.disable() }, copy.disable) : snapshot.state === 'ready' || snapshot.state === 'failed' || snapshot.state === 'disabled' ? createElement('button', { type: 'button', className: 'dsh-mobile-settings_selector', onClick: () => void controller.enableFromGesture() }, copy.enable) : createElement('button', { type: 'button', className: 'dsh-mobile-settings_selector', disabled: true }, copy.busy),
    ),
  )
}
