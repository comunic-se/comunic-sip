// Reconhecimento e normalização de telefones brasileiros para o click-to-call.
// Discagem no formato do PBX: DDD + número, sem o 55 (igual à aba Contatos).

/**
 * Candidatos no texto: de 8 a 13 dígitos, com + opcional no início e, entre os dígitos,
 * espaço, hífen ou parênteses. Não pega pedaço de número/palavra maior nem parte de
 * valor decimal ou caminho (1.234.567,89 / pedido/12345678).
 */
export const PHONE_CANDIDATE = /(?<![\w+.,/])\+?\(?\d(?:[\s()-]{0,2}\d){7,12}\)?(?![\w]|[.,/]\d)/g;

/**
 * Formatos aceitos (X = 0–9, Z = 1–9), com ou sem -, () e espaços:
 *   XXXXXXXX          fixo local          → como está
 *   9XXXXXXXX         celular local       → como está
 *   ZZXXXXXXXX        DDD + fixo          → como está
 *   ZZ9XXXXXXXX       DDD + celular       → como está
 *   0ZZXXXXXXXX       0 + DDD + fixo      → sem o 0
 *   0ZZ9XXXXXXXX      0 + DDD + celular   → sem o 0
 *   (+)55ZZXXXXXXXX   país + DDD + fixo   → sem o 55
 *   (+)55ZZ9XXXXXXXX  país + DDD + celular→ sem o 55
 * Devolve só dígitos no formato do PBX, ou null se não for telefone.
 * Recusa datas, horários e CPF/CNPJ pontuados. 0800/0300 não passam (DDD não tem 0).
 */
export function toDialable(text: string): string | null {
  const raw = String(text ?? '').trim();
  if (!raw || /[/:]/.test(raw)) return null;                 // datas e horários
  if (/\d{3}\.\d{3}\.\d{3}-\d{2}/.test(raw)) return null;    // CPF
  if (/\d{2}\.\d{3}\.\d{3}\/?\d{4}-?\d{2}/.test(raw)) return null; // CNPJ
  const d = raw.replace(/\D/g, '');
  const plus = raw.startsWith('+');
  const ddd = /^[1-9]{2}/;
  if (plus) {
    // + só com o código do Brasil
    return /^55[1-9]{2}(?:\d{8}|9\d{8})$/.test(d) ? d.slice(2) : null;
  }
  switch (d.length) {
    case 8: return d;                                          // XXXXXXXX
    case 9: return d[0] === '9' ? d : null;                    // 9XXXXXXXX
    case 10: return ddd.test(d) ? d : null;                    // ZZXXXXXXXX
    case 11:
      if (d[0] === '0') return ddd.test(d.slice(1)) ? d.slice(1) : null; // 0ZZXXXXXXXX
      return ddd.test(d) && d[2] === '9' ? d : null;            // ZZ9XXXXXXXX
    case 12:
      if (d[0] === '0') return ddd.test(d.slice(1)) && d[3] === '9' ? d.slice(1) : null; // 0ZZ9XXXXXXXX
      if (d.startsWith('55')) return ddd.test(d.slice(2)) ? d.slice(2) : null;          // 55ZZXXXXXXXX
      return null;
    case 13:
      return d.startsWith('55') && ddd.test(d.slice(2)) && d[4] === '9' ? d.slice(2) : null; // 55ZZ9XXXXXXXX
    default: return null;
  }
}

/** Exibição amigável: (21) 99752-1670, (21) 3333-4444, 99752-1670, 3333-4444 */
export function formatBR(d: string): string {
  switch (d.length) {
    case 8: return `${d.slice(0, 4)}-${d.slice(4)}`;
    case 9: return `${d.slice(0, 5)}-${d.slice(5)}`;
    case 11: return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
    case 10: return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
    default: return d;
  }
}

/** Só caracteres de telefone (dígitos, espaço, ( ) . - + * #): o que dá para limpar e discar. */
export const looksLikeNumber = (text: string): boolean => /^[\d\s().+*#-]+$/.test(String(text ?? '').trim()) && /\d/.test(text);

/**
 * Número para o PBX a partir do que a pessoa digitou/colou, em QUALQUER saída (teclado,
 * histórico, contatos, transferência). O PBX não aceita espaço, traço nem parênteses:
 *   - telefone brasileiro válido → DDD + número (mesma regra do click-to-call, sem 55);
 *   - resto (ramal, *código, 0800, internacional) → só dígitos, * e #.
 */
export function toPbxNumber(text: string): string {
  const raw = String(text ?? '').trim();
  return toDialable(raw) ?? raw.replace(/[^\d*#]/g, '');
}
