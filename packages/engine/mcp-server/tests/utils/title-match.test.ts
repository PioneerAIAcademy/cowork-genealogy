import { describe, it, expect } from "vitest";
import { foldTitleText, prepareTitleTerms, titleMatches } from "../../src/utils/title-match.js";

const match = (title: string | undefined, ...terms: string[]) =>
  titleMatches(title, prepareTitleTerms(terms));

describe("titleMatches", () => {
  it("finds a word inside the title, ignoring case", () => {
    expect(match("Hjelmeland, Norge, Folketelling", "hjelmeland")).toBe(true);
    expect(match("Hjelmeland, Norge, Folketelling", "HJELMELAND")).toBe(true);
  });

  it("matches a title word one letter off when the word has 6 or more letters", () => {
    expect(match("Nerstrand, Norge, Folketelling", "Nedstrand")).toBe(true);
    expect(match("Nerstrand; krets 1-7, L0264", "Nedstrand")).toBe(true);
    expect(match("Tysvar, Norge, Folketelling", "Tysvær")).toBe(true);
  });

  it("does not match a word two letters off", () => {
    expect(match("Nerstran, Norge, Folketelling", "Nedstrand")).toBe(false);
    expect(match("Hjelmeland, Norge, Folketelling", "Hjelmstad")).toBe(false);
  });

  it("allows a letter off at exactly 6 letters, and not under", () => {
    expect(match("Bergen, Norge, Folketelling", "Borgen")).toBe(true);
    expect(match("Voss, Norge, Folketelling", "Vass")).toBe(false);
    expect(match("Odda, Norge, Folketelling", "Oddu")).toBe(false);
  });

  it("ignores accents and folds Nordic letters", () => {
    expect(match("Tromsø, Norge", "Tromso")).toBe(true);
    expect(match("Tromso, Norge", "Tromsø")).toBe(true);
    expect(match("Ærø, Danmark", "aero")).toBe(true);
    expect(match("Sankt Gallen, Schweiz", "sankt gällen")).toBe(true);
  });

  it("needs a multi-word term as written, with any spacing", () => {
    expect(match("Nedre  Eiker, Norge", "nedre eiker")).toBe(true);
    expect(match("Eiker Nedre, Norge", "nedre eiker")).toBe(false);
  });

  it("matches when any one term does", () => {
    expect(match("Nerstrand, Norge", "Tysvær", "Nerstrand")).toBe(true);
    expect(match("Hjelmeland, Norge", "Tysvær", "Nerstrand")).toBe(false);
  });

  it("never matches a volume with no title", () => {
    expect(match(undefined, "Nedstrand")).toBe(false);
    expect(match("", "Nedstrand")).toBe(false);
  });
});

describe("foldTitleText", () => {
  it("lowercases and strips marks", () => {
    expect(foldTitleText("ØRSTA Åsane Æble Straße")).toBe("orsta asane aeble strasse");
  });
});
