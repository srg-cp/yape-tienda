'use strict';
/**
 * Interpreta el texto de una notificación de Yape.
 * Formatos vistos (pueden variar; por eso la app reenvía el texto crudo y el
 * parseo se hace aquí, en el servidor, donde es fácil de actualizar):
 *   "Yape! JUAN PEREZ te envió un pago por S/ 29.87. El cód. de seguridad es: 427"
 *   "Juan P. te envió un pago por S/ 29.87"
 *   "Juan P. te yapeó S/ 29.87"
 */

const PAYMENT_PATTERNS = [
  /(?:yape!?\s*)?(.{1,80}?)\s+te\s+envi[oó]\s+un\s+pago\s+por\s+S\/\.?\s*([\d.,]+)/i,
  /(?:yape!?\s*)?(.{1,80}?)\s+te\s+yape[oó]\s+S\/\.?\s*([\d.,]+)/i,
];
const CODE_PATTERN = /c[oó]d(?:igo|\.)?\s*(?:de\s+)?seguridad\s*(?:es)?\s*:?\s*(\d{3})\b/i;

/** "1,250.50" -> 125050 ; "29.87" -> 2987 ; "29,87" -> 2987 ; "29" -> 2900 */
function parseAmountToCents(raw) {
  if (!raw) return null;
  let s = String(raw).trim().replace(/[.,]+$/, ''); // quita punto final de la oración
  if (!/^[\d.,]+$/.test(s)) return null;
  if (s.includes('.') && s.includes(',')) {
    // el último separador es el decimal
    if (s.lastIndexOf('.') > s.lastIndexOf(',')) s = s.replace(/,/g, '');
    else s = s.replace(/\./g, '').replace(',', '.');
  } else if (s.includes(',')) {
    // "29,87" decimal ; "1,250" miles
    s = /,\d{1,2}$/.test(s) ? s.replace(',', '.') : s.replace(/,/g, '');
  } else if ((s.match(/\./g) || []).length > 1) {
    s = s.replace(/\.(?=.*\.)/g, ''); // "1.250.50" -> "1250.50"
  }
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [ent, dec = ''] = s.split('.');
  const cents = parseInt(ent, 10) * 100 + parseInt((dec + '00').slice(0, 2), 10);
  return Number.isFinite(cents) && cents > 0 ? cents : null;
}

function cleanName(name) {
  return String(name || '')
    .replace(/^\s*(yape!?|confirmaci[oó]n de pago)\s*[:\-]?\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

/**
 * @returns {{amountCents:number, senderName:string, securityCode:string|null}|null}
 */
function parseYapeNotification({ title = '', text = '', bigText = '' }) {
  // Se prueba primero el texto expandido, luego el normal, luego todo junto
  const candidates = [bigText, text, `${title} ${text}`, `${title} ${bigText}`].filter(Boolean);
  for (const c of candidates) {
    const flat = c.replace(/\s+/g, ' ');
    for (const re of PAYMENT_PATTERNS) {
      const m = flat.match(re);
      if (!m) continue;
      const amountCents = parseAmountToCents(m[2]);
      if (!amountCents) continue;
      const all = `${title} ${text} ${bigText}`.replace(/\s+/g, ' ');
      const code = all.match(CODE_PATTERN);
      return {
        amountCents,
        senderName: cleanName(m[1]),
        securityCode: code ? code[1] : null,
      };
    }
  }
  return null;
}

module.exports = { parseYapeNotification, parseAmountToCents };
