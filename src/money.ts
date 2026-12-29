/** Amount input from spec 3.4. Zero matches: refusing it is a business rule, not a format rule. */
export const AMOUNT_PATTERN = /^(0|[1-9]\d{0,6})(\.\d{1,2})?$/;

/** Converts an amount such as "300.5" to whole cents, without parsing it as a decimal number. */
export function parseAmount(text: string): number {
  if (!AMOUNT_PATTERN.test(text)) {
    throw new RangeError("Amount does not match the required format.");
  }
  const [dollars, cents = ""] = text.split(".");
  return Number(dollars) * 100 + Number(cents.padEnd(2, "0"));
}

/** Converts whole cents to text with two decimals. Accepts totals larger than a single request. */
export function formatCents(cents: number): string {
  if (!Number.isSafeInteger(cents) || cents < 0) {
    throw new RangeError("Cents must be a whole number that is not negative.");
  }
  const remainder = cents % 100;
  return `${(cents - remainder) / 100}.${String(remainder).padStart(2, "0")}`;
}
