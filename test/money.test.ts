import { describe, expect, test } from "vitest";
import { formatCents, parseAmount } from "../src/money.ts";

describe("parseAmount", () => {
  test.each(["-5", "1.001", "1e3", "1,000", "", "10000000"])("T11: refuses %j", (text) => {
    expect(() => parseAmount(text)).toThrow(RangeError);
  });

  test.each([" 1", "1 ", "1\n", "+1", "01", "00", ".5", "1.", "1.2.3", "$1", "0x10", "NaN", "٣"])(
    "refuses %j",
    (text) => {
      expect(() => parseAmount(text)).toThrow(RangeError);
    },
  );

  test.each([
    ["0.29", 29],
    ["4.35", 435],
    ["9999999.99", 999_999_999],
  ])("T12: converts %j exactly", (text, cents) => {
    expect(parseAmount(text)).toBe(cents);
  });

  test.each([
    ["300", 30_000],
    ["300.5", 30_050],
    ["300.05", 30_005],
    ["0.01", 1],
  ])("converts %j to %i cents", (text, cents) => {
    expect(parseAmount(text)).toBe(cents);
  });

  test.each(["0", "0.0", "0.00"])("accepts %j, because refusing zero is a business rule", (text) => {
    expect(parseAmount(text)).toBe(0);
  });
});

describe("formatCents", () => {
  test.each([
    [0, "0.00"],
    [5, "0.05"],
    [50, "0.50"],
    [100, "1.00"],
    [1_000_000, "10000.00"],
    // Close to the largest whole number JavaScript can hold exactly.
    [9_007_199_254_740_899, "90071992547408.99"],
  ])("writes %i cents as %j", (cents, text) => {
    expect(formatCents(cents)).toBe(text);
  });

  test.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("refuses %d", (cents) => {
    expect(() => formatCents(cents)).toThrow(RangeError);
  });
});

describe("parsing and formatting together", () => {
  test.each([
    ["300", "300.00"],
    ["300.5", "300.50"],
    ["300.00", "300.00"],
    ["0.29", "0.29"],
    ["4.35", "4.35"],
    ["9999999.99", "9999999.99"],
  ])("%j comes back as %j", (text, formatted) => {
    expect(formatCents(parseAmount(text))).toBe(formatted);
  });

  test("every cent value survives the round trip at both ends of the range", () => {
    const wrong: number[] = [];
    for (const start of [0, 999_900_000]) {
      for (let cents = start; cents < start + 100_000; cents++) {
        if (parseAmount(formatCents(cents)) !== cents) wrong.push(cents);
      }
    }
    expect(wrong).toEqual([]);
  });
});
