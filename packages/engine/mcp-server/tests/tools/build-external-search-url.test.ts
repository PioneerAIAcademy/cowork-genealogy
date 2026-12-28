import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, writeFile, readFile, rm } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import {
  buildExternalSearchUrl,
  buildExternalSearchUrlSchema,
  buildExternalSearchUrlTool,
  type BuildExternalSearchUrlAttributes,
  type GenetekaLookups,
  type GenetekaPlaceLookup,
} from "../../src/tools/build-external-search-url.js";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";

describe("build_external_search_url", () => {
  describe("one passing case per site", () => {
    it("ancestry: name/birth/birthplace/residence/relatives, underscore-joined", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        attributes: {
          givenName: "Patrick",
          surname: "Flynn",
          birthYear: 1845,
          birthPlace: "Ireland",
          residenceYear: 1870,
          residencePlace: "Schuylkill County, Pennsylvania",
          fatherGivenName: "Michael",
          fatherSurname: "Flynn",
        },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(
        "https://www.ancestry.com/search/?name=Patrick_Flynn&birth=1845&birthplace=Ireland" +
          "&residence=1870_Schuylkill+County%2C+Pennsylvania&father=Michael_Flynn",
      );
    });

    it("myheritage: first/last/birth_year/birth_place, fixed action=query", () => {
      const r = buildExternalSearchUrl({
        site: "myheritage",
        attributes: { givenName: "Patrick", surname: "Flynn", birthYear: 1845, birthPlace: "Ireland" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(
        "https://www.myheritage.com/research?s=1&formId=master&formMode=1&useTranslation=1&exactSearch=" +
          "&p=1&action=query&view_mode=card&qname=Name+fn.Patrick+fnmo.1+ln.Flynn+lnmsrs.false" +
          "&qevents-event1=Event+et.birth+ey.1845&qevents=List",
      );
    });

    it("findmypast: firstname/lastname/yearofbirth/keywordsplace", () => {
      const r = buildExternalSearchUrl({
        site: "findmypast",
        attributes: { givenName: "Patrick", surname: "Flynn", birthYear: 1845, birthPlace: "Ireland" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(
        "https://www.findmypast.com/search/results?firstname=Patrick&lastname=Flynn&yearofbirth=1845&keywordsplace=Ireland",
      );
    });

    it("findagrave: firstname/lastname/birthyear/deathyear, no place parameter", () => {
      const r = buildExternalSearchUrl({
        site: "findagrave",
        attributes: {
          givenName: "Patrick",
          surname: "Flynn",
          deathYear: 1908,
          deathPlace: "Pennsylvania",
        },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      // deathPlace is not a recognized attribute for findagrave (see the
      // "location removed" note below) — it's flagged, not silently dropped.
      expect(r.notes.some((n) => n.includes("'deathPlace'") && n.includes("findagrave"))).toBe(true);
      expect(r.url).toBe(
        "https://www.findagrave.com/memorial/search?firstname=Patrick&lastname=Flynn&deathyear=1908",
      );
    });

    // Spec §11.2/§11.1: these assert the grammar captured from each site's OWN
    // results URL in a browser, which is the only thing that established these
    // names. A vitest case still cannot prove a name binds live (§9).
    it("newspapers: a place strips its 'County' suffix and pairs with its state code", () => {
      for (const place of ["Schuylkill, Pennsylvania, United States", "Schuylkill County, Pennsylvania"]) {
        const r = buildExternalSearchUrl({ site: "newspapers", attributes: { surname: "Flynn", searchPlace: place } });
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.url).toContain("region=us-pa");
        expect(r.url).toContain("county=Schuylkill");
        expect(r.url).not.toContain("County");
      }
    });

    it("newspapers: a place with no US state scopes nothing, and says so", () => {
      const r = buildExternalSearchUrl({
        site: "newspapers",
        attributes: { surname: "Flynn", searchPlace: "County Roscommon, Ireland" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).not.toContain("region=");
      expect(r.url).not.toContain("county=");
      expect(r.notes.some((n) => /'searchPlace' names no US state/.test(n))).toBe(true);
    });

    it("newspapers: a state alone scopes the region with no county", () => {
      const r = buildExternalSearchUrl({ site: "newspapers", attributes: { surname: "Flynn", searchPlace: "Pennsylvania" } });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toContain("region=us-pa");
      expect(r.url).not.toContain("county=");
      expect(r.notes.some((n) => /'searchPlace' names no US state/.test(n))).toBe(false);
    });

    it("myheritage: a year displaces a place — the site takes them as separate event slots", () => {
      const withYear = buildExternalSearchUrl({
        site: "myheritage",
        attributes: { surname: "Flynn", birthYear: 1845, birthPlace: "Ireland" },
      });
      expect(withYear.ok).toBe(true);
      if (!withYear.ok) return;
      expect(withYear.url).toContain("qevents-event1=Event+et.birth+ey.1845");
      expect(withYear.url).not.toContain("ep.Ireland");
      // Only one event slot ships: the second is `qevents-any/1event_1`, whose
      // `/` would encode as %2F and was never measured that way.
      expect(withYear.url).not.toContain("any%2F1event_1");

      const placeOnly = buildExternalSearchUrl({
        site: "myheritage",
        attributes: { surname: "Flynn", birthPlace: "Ireland" },
      });
      expect(placeOnly.ok).toBe(true);
      if (!placeOnly.ok) return;
      expect(placeOnly.url).toContain("qevents-event1=Event+et.any+ep.Ireland+epmo.similar");
      expect(placeOnly.notes.some((n) => n.includes("is not used by myheritage"))).toBe(false);
    });

    // A caller that is not told logs a place the search never used.
    it("myheritage: an event the one slot drops is reported, not silently lost", () => {
      const r = buildExternalSearchUrl({
        site: "myheritage",
        attributes: { surname: "Flynn", birthYear: 1845, deathYear: 1908, birthPlace: "Ireland", deathPlace: "Pennsylvania" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      for (const attr of ["deathYear", "birthPlace", "deathPlace"]) {
        expect(r.notes).toContain(
          `'${attr}' is not used by myheritage when birthYear is supplied — the site's search takes one event`,
        );
      }
      expect(r.notes.some((n) => n.startsWith("'birthYear'"))).toBe(false);

      const deathYearWins = buildExternalSearchUrl({
        site: "myheritage",
        attributes: { surname: "Flynn", deathYear: 1908, birthPlace: "Ireland" },
      });
      expect(deathYearWins.ok).toBe(true);
      if (!deathYearWins.ok) return;
      expect(deathYearWins.url).toContain("et.death+ey.1908");
      expect(deathYearWins.notes).toContain(
        "'birthPlace' is not used by myheritage when deathYear is supplied — the site's search takes one event",
      );
    });

    it("myheritage: marriage year and parent names are reported unused, not silently dropped", () => {
      const r = buildExternalSearchUrl({
        site: "myheritage",
        attributes: { surname: "Flynn", marriageYear: 1870, fatherGivenName: "John", motherSurname: "Kenny" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      for (const attr of ["marriageYear", "fatherGivenName", "motherSurname"]) {
        expect(r.notes.some((n) => n.includes(`'${attr}' is not used by myheritage`))).toBe(true);
      }
    });

    it("newspapers: keyword is space-joined (form-encoded as +), date and place decompose", () => {
      const r = buildExternalSearchUrl({
        site: "newspapers",
        attributes: { givenName: "Patrick", surname: "Flynn", searchYear: "1908", searchPlace: "Schuylkill, Pennsylvania" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(
        "https://www.newspapers.com/search/results/?keyword=Patrick+Flynn&date-start=1908&date-end=1908" +
          "&region=us-pa&county=Schuylkill",
      );
    });

    it("chronicling_america: q space-joined, dates=YYYY/YYYY, state as the fa= facet, dl=page fixed", () => {
      const r = buildExternalSearchUrl({
        site: "chronicling_america",
        attributes: {
          givenName: "Patrick",
          surname: "Flynn",
          searchStartYear: 1900,
          searchEndYear: 1910,
          usState: "Pennsylvania",
        },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(
        "https://www.loc.gov/collections/chronicling-america/?dl=page&q=Patrick+Flynn&dates=1900%2F1910&fa=location_state:pennsylvania",
      );
    });

    it("digital_newspaper_archive: only q=given+surname appended to a required baseUrl", () => {
      const r = buildExternalSearchUrl({
        site: "digital_newspaper_archive",
        baseUrl: "https://newspapers.lib.utah.edu/search",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://newspapers.lib.utah.edu/search?q=Patrick+Flynn");
    });

    it("archives_gov: personOrOrg + fixed dataSource=authority, and NO place parameter", () => {
      const r = buildExternalSearchUrl({
        site: "archives_gov",
        attributes: { givenName: "Patrick", surname: "Flynn", birthPlace: "Ireland" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      // `geographicReference` was removed by live verification (review round 5),
      // the same way findagrave's `location` was: measured against the catalog's
      // own backend, `personOrOrg=Flynn` returns 43 under `description` and 19
      // under the shipped `authority`, and adding
      // `geographicReference=Pennsylvania` returns 0 in BOTH. A supplied place
      // cost the researcher the whole result set.
      expect(r.url).toBe(
        "https://catalog.archives.gov/search?dataSource=authority&availableOnline=false" +
          "&personOrOrg=Patrick+Flynn",
      );
      expect(r.url).not.toContain("geographicReference");
      // The dropped attribute is reported, not swallowed.
      expect(r.notes.some((n) => /'birthPlace' is not used by archives_gov/.test(n))).toBe(true);
    });

    it("archives_gov carries the scope caution, since a nil there is expected", () => {
      const r = buildExternalSearchUrl({
        site: "archives_gov",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.notes.some((n) => /name-authority index \(record creators\)/.test(n))).toBe(true);
      expect(r.notes.some((n) => /not evidence the record does not exist/.test(n))).toBe(true);
    });

    it("archive_org: query is the only field, space-joined", () => {
      const r = buildExternalSearchUrl({
        site: "archive_org",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://archive.org/search?query=Patrick+Flynn");
    });

    it("billiongraves: GivenNames/FamilyName/EventBirthYear/EventDeathYear", () => {
      const r = buildExternalSearchUrl({
        site: "billiongraves",
        attributes: { givenName: "Patrick", surname: "Flynn", birthYear: 1845, deathYear: 1908 },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(
        "https://billiongraves.com/search/results?GivenNames=Patrick&FamilyName=Flynn" +
          "&EventBirthYear=1845&EventDeathYear=1908",
      );
    });

    it("digitalarkivet: a single birthYear fills both ends of the range field", () => {
      const r = buildExternalSearchUrl({
        site: "digitalarkivet",
        attributes: { givenName: "Patrick", surname: "Flynn", birthYear: 1845, birthPlace: "Ireland" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(
        "https://www.digitalarkivet.no/en/search/persons/advanced?firstname=Patrick&lastname=Flynn" +
          "&birth_year_from=1845&birth_year_to=1845&birth_place=Ireland",
      );
    });

    it("antenati: nome/cognome/anno/localita, Italian field names", () => {
      const r = buildExternalSearchUrl({
        site: "antenati",
        attributes: { givenName: "Patrick", surname: "Flynn", birthYear: 1845, birthPlace: "Ireland" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(
        "https://antenati.cultura.gov.it/search-nominative/?nome=Patrick&cognome=Flynn" +
          "&anno=1845&localita=Ireland",
      );
    });

    // Every openarch expectation below is the probe-confirmed shape (measured
    // 2026-10-22): the name-only marriage URL returned the 24-6-1827 Rijnsburg
    // marriage the issue's feedback bundle asked for, while the site's
    // eventtype/eventplace URL filters hid existing records (an 1800 baptism,
    // every spelling of a comma-qualified place) — so `name` is the only
    // parameter sent, and the URLs here must stay filter-free.
    it("openarch: a name-only search joins the parts into the free-text name field, on the English UI", () => {
      const r = buildExternalSearchUrl({
        site: "openarch",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.openarchieven.nl/search.php?lang=en&name=Patrick+Flynn");
    });

    it("openarch: a marriage year rides inside name as a YYYY-YYYY period — never as eventtype/eventplace filters", () => {
      const r = buildExternalSearchUrl({
        site: "openarch",
        attributes: { givenName: "Maijert", surname: "Zwaan", marriageYear: 1827, marriagePlace: "Rijnsburg" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.openarchieven.nl/search.php?lang=en&name=Maijert+Zwaan+1827-1827");
      expect(r.url).not.toContain("eventtype");
      expect(r.url).not.toContain("eventplace");
      // The supplied place reaches the user as results-page guidance instead.
      expect(r.notes.some((n) => /narrow by event type and the place \(Rijnsburg\) on the results page/.test(n))).toBe(
        true,
      );
    });

    it("openarch: a birth year scopes the period the same way", () => {
      const r = buildExternalSearchUrl({
        site: "openarch",
        attributes: { surname: "Zwaan", birthYear: 1802, birthPlace: "Rijnsburg" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.openarchieven.nl/search.php?lang=en&name=Zwaan+1802-1802");
    });

    it("openarch: a death year scopes the period the same way", () => {
      const r = buildExternalSearchUrl({
        site: "openarch",
        attributes: { givenName: "Maijert", surname: "Zwaan", deathYear: 1871, deathPlace: "Rijnsburg" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.openarchieven.nl/search.php?lang=en&name=Maijert+Zwaan+1871-1871");
    });

    it("openarch: a place-only event adds no period and no filters — the place goes to the guidance note", () => {
      const r = buildExternalSearchUrl({
        site: "openarch",
        attributes: { givenName: "Maijert", surname: "Zwaan", marriagePlace: "Rijnsburg" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.openarchieven.nl/search.php?lang=en&name=Maijert+Zwaan");
      expect(r.notes.some((n) => /the place \(Rijnsburg\) on the results page/.test(n))).toBe(true);
    });

    it("openarch: birth beats death for the period when both are supplied (precedence after marriage)", () => {
      const r = buildExternalSearchUrl({
        site: "openarch",
        attributes: { surname: "Zwaan", birthYear: 1802, deathYear: 1871 },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.openarchieven.nl/search.php?lang=en&name=Zwaan+1802-1802");
      expect(r.notes.some((n) => /'deathYear' is not used by openarch when birth attributes are supplied/.test(n))).toBe(
        true,
      );
    });

    it("openarch: hyphens in name parts become spaces (the site's exclude operator), the period's hyphen stays", () => {
      const r = buildExternalSearchUrl({
        site: "openarch",
        attributes: { givenName: "Johanna-Willemina", surname: "van der Zwaan", birthYear: 1795 },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(
        "https://www.openarchieven.nl/search.php?lang=en&name=Johanna+Willemina+van+der+Zwaan+1795-1795",
      );
    });

    it("openarch: a year/place with no name part refuses as no_attributes, saying why", () => {
      const r = buildExternalSearchUrl({
        site: "openarch",
        attributes: { marriageYear: 1827, marriagePlace: "Rijnsburg" },
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("no_attributes");
      expect(r.errors.some((e) => /takes only the name field/.test(e))).toBe(true);
    });

    it("library_archives_canada: FirstName/LastName/YearOfBirth, fixed DataSource+ST", () => {
      const r = buildExternalSearchUrl({
        site: "library_archives_canada",
        attributes: { givenName: "Patrick", surname: "Flynn", birthYear: 1845 },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(
        "https://recherche-collection-search.bac-lac.gc.ca/eng/Home/Result?DataSource=Genealogy%7CCensus" +
          "&ST=SCTB&FirstName=Patrick&LastName=Flynn&YearOfBirth=1845",
      );
    });

    it("american_ancestors: name travels through Keywords, not a non-binding Name.First/Name.Last", () => {
      const r = buildExternalSearchUrl({
        site: "american_ancestors",
        attributes: { givenName: "Patrick", surname: "Flynn", birthYear: 1845, birthPlace: "Ireland" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(
        "https://app.americanancestors.org/SearchResults/AdvancedSearch?Keywords=Patrick+Flynn" +
          "&Location=Ireland&FromYear=1845&ToYear=1845",
      );
    });

    it("italian_genealogy: keywords + the three fixed params from the one confirmed-working URL", () => {
      const r = buildExternalSearchUrl({
        site: "italian_genealogy",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(
        "https://www.italiangenealogy.com/forum/search?terms=all&sf=all&sr=posts&keywords=Patrick+Flynn",
      );
    });
  });

  describe("locale: ancestry.co.uk / findmypast.co.uk (issue #1980 launch scope)", () => {
    it("locale uk builds against ancestry.co.uk with the same parameters", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        locale: "uk",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.ancestry.co.uk/search/?name=Patrick_Flynn");
    });

    it("locale uk builds against findmypast.co.uk with the same parameters", () => {
      const r = buildExternalSearchUrl({
        site: "findmypast",
        locale: "uk",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.findmypast.co.uk/search/results?firstname=Patrick&lastname=Flynn");
    });

    it("locale us (or omitted) builds against the .com default", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        locale: "us",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.ancestry.com/search/?name=Patrick_Flynn");
    });

    it("locale uk is noted, not silently ignored, for a site with no UK variant", () => {
      const r = buildExternalSearchUrl({
        site: "findagrave",
        locale: "uk",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.findagrave.com/memorial/search?firstname=Patrick&lastname=Flynn");
      expect(r.notes.some((n) => n.includes("uk") && n.includes("findagrave"))).toBe(true);
    });

    it("a curated baseUrl overrides locale — a curated link already names its own host", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        locale: "uk",
        baseUrl: "https://www.ancestry.com/search/collections/8054/",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.ancestry.com/search/collections/8054/?name=Patrick_Flynn");
    });
  });

  describe("Chronicling America corrections (issue #1980)", () => {
    it("never emits start_date/end_date", () => {
      const r = buildExternalSearchUrl({
        site: "chronicling_america",
        attributes: { givenName: "Patrick", surname: "Flynn", searchStartYear: 1900, searchEndYear: 1910 },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).not.toMatch(/start_date|end_date/);
      expect(r.url).toMatch(/dates=1900%2F1910/);
    });

    it("omits dates entirely when only one bound is given", () => {
      const r = buildExternalSearchUrl({
        site: "chronicling_america",
        attributes: { givenName: "Patrick", surname: "Flynn", searchStartYear: 1900 },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).not.toMatch(/dates=/);
    });

    it("never emits qs — q is the parameter that actually filters on the live site", () => {
      const r = buildExternalSearchUrl({
        site: "chronicling_america",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).not.toMatch(/[?&]qs=/);
      expect(r.url).toMatch(/[?&]q=Patrick\+Flynn/);
    });
  });

  describe("free-text keywords (newspapers, chronicling_america, digital_newspaper_archive)", () => {
    it("appends to newspapers.com's query alongside the name", () => {
      const r = buildExternalSearchUrl({
        site: "newspapers",
        attributes: { givenName: "Patrick", surname: "Flynn", keywords: "obituary" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toMatch(/keyword=Patrick\+Flynn\+obituary/);
    });

    it("appends to chronicling_america's q alongside the name", () => {
      const r = buildExternalSearchUrl({
        site: "chronicling_america",
        attributes: { givenName: "Patrick", surname: "Flynn", keywords: "obituary" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toMatch(/[?&]q=Patrick\+Flynn\+obituary/);
    });

    it("appends to digital_newspaper_archive's q alongside the name", () => {
      const r = buildExternalSearchUrl({
        site: "digital_newspaper_archive",
        baseUrl: "https://newspapers.lib.utah.edu/search",
        attributes: { givenName: "Patrick", surname: "Flynn", keywords: "obituary" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://newspapers.lib.utah.edu/search?q=Patrick+Flynn+obituary");
    });

    it("preserves an exact phrase the caller quotes itself", () => {
      const r = buildExternalSearchUrl({
        site: "newspapers",
        attributes: { keywords: '"Patrick Flynn"' },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toMatch(/keyword=%22Patrick\+Flynn%22/);
    });

    it("is not a recognized parameter for structured-name sites (ancestry) — noted, not silently dropped", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        attributes: { givenName: "Patrick", surname: "Flynn", keywords: "obituary" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).not.toMatch(/obituary/);
      expect(r.notes.some((n) => n.includes("'keywords'") && n.includes("ancestry"))).toBe(true);
    });
  });

  describe("searchYear accepts a range, not just a single year", () => {
    it("passes a hyphenated range straight through", () => {
      const r = buildExternalSearchUrl({
        site: "newspapers",
        attributes: { givenName: "Patrick", surname: "Flynn", searchYear: "1880-1905" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toMatch(/date-start=1880&date-end=1905/);
    });
  });

  describe("sid is never emitted", () => {
    it("is not in any per-site table's own output", () => {
      const r = buildExternalSearchUrl({
        site: "findmypast",
        attributes: { givenName: "Patrick", surname: "Flynn", birthYear: 1845 },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).not.toMatch(/sid=/);
    });

    it("is stripped from a supplied baseUrl, while other params are preserved", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "https://www.ancestry.com/search/collections/8054/?sid=abc123&foo=bar",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).not.toMatch(/sid=/);
      expect(r.url).toMatch(/foo=bar/);
      expect(r.url).toMatch(/name=Patrick_Flynn/);
    });

    it("is stripped case-insensitively (SID, Sid)", () => {
      const upper = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "https://www.ancestry.com/search/collections/8054/?SID=abc123&foo=bar",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      const mixed = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "https://www.ancestry.com/search/collections/8054/?Sid=abc123&foo=bar",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(upper.ok).toBe(true);
      expect(mixed.ok).toBe(true);
      if (!upper.ok || !mixed.ok) return;
      expect(upper.url).not.toMatch(/[?&][Ss][Ii][Dd]=/);
      expect(mixed.url).not.toMatch(/[?&][Ss][Ii][Dd]=/);
      expect(upper.url).toMatch(/foo=bar/);
    });
  });

  describe("baseUrl append, both join characters", () => {
    it("uses ? when the base URL has no existing query string", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "https://www.ancestry.com/search/collections/8054/",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.ancestry.com/search/collections/8054/?name=Patrick_Flynn");
    });

    it("uses & when the base URL already has a query string", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "https://www.ancestry.com/search/collections/8054/?collection=8054",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(
        "https://www.ancestry.com/search/collections/8054/?collection=8054&name=Patrick_Flynn",
      );
    });
  });

  describe("baseUrl edge cases (found in review)", () => {
    it("appends the query before a #fragment, not after it", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "https://www.ancestry.com/search/collections/8054/#facets",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(
        "https://www.ancestry.com/search/collections/8054/?name=Patrick_Flynn#facets",
      );
    });

    it("preserves an existing query containing a literal ? without dropping anything after it", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "https://www.ancestry.com/search/collections/8054/?a=1?b=2",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(
        "https://www.ancestry.com/search/collections/8054/?a=1?b=2&name=Patrick_Flynn",
      );
    });

    it("does not re-encode an existing value already in a different valid encoding", () => {
      // A key the tool never sets (not `name`, which the next test covers
      // separately as an override case) — this test is purely about leaving
      // an untouched existing value's own encoding alone.
      const r = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "https://www.ancestry.com/search/collections/8054/?ref=Smith%2C%20John",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toMatch(/[?&]ref=Smith%2C%20John(&|$)/);
    });

    it("overrides rather than duplicates a key the curated baseUrl already carries (review finding)", () => {
      // ?name=John_Smith + the tool's own name=Patrick_Flynn used to ship as
      // both, `?name=John_Smith&name=Patrick_Flynn` — parser-dependent which
      // one a receiving site actually uses. The tool's own value must win,
      // with no leftover duplicate key.
      const r = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "https://www.ancestry.com/search/collections/8054/?name=John_Smith",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.ancestry.com/search/collections/8054/?name=Patrick_Flynn");
    });

    it("overrides a fixed param the curated baseUrl already carries, not just an attribute-derived one", () => {
      // ?dl=title (a curated Chronicling America link's own value) collided
      // with the tool's own required dl=page — the spec calls dl=page
      // required precisely because without it the search hits newspaper
      // titles, not digitised pages, so a stale dl=title silently coexisting
      // defeats the one param the correction exists to guarantee.
      const r = buildExternalSearchUrl({
        site: "chronicling_america",
        baseUrl: "https://www.loc.gov/collections/chronicling-america/?dl=title",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.loc.gov/collections/chronicling-america/?dl=page&q=Patrick+Flynn");
    });

    it("does not delete a curated baseUrl's own value for a key this call never supplies (review finding)", () => {
      // siteWideParams() always declares every key a site recognizes,
      // undefined-valued when the caller omits that attribute — an earlier
      // version of the override fix built `overriddenKeys` from
      // `Object.keys(params)` directly, which named every key the site could
      // ever emit rather than the ones this call is actually setting, and
      // silently deleted an already-correct curated value with nothing to
      // replace it and no note.
      const r = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "https://www.ancestry.com/search/collections/8054/?birthplace=Boston",
        attributes: { givenName: "Patrick", surname: "Flynn" }, // no birthPlace supplied
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.ancestry.com/search/collections/8054/?birthplace=Boston&name=Patrick_Flynn");
    });

    it("preserves an existing valueless flag parameter as-is", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "https://www.ancestry.com/search/collections/8054/?flag",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toMatch(/[?&]flag(&|$)/);
      expect(r.url).not.toMatch(/flag=/);
    });

    it("applies the site's fixed params even when appending onto a baseUrl", () => {
      const r = buildExternalSearchUrl({
        site: "myheritage",
        baseUrl: "https://www.myheritage.com/research?collection=123",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toMatch(/[?&]action=query(&|$)/);
    });

    it("applies chronicling_america's required dl=page even when appending onto a baseUrl", () => {
      const r = buildExternalSearchUrl({
        site: "chronicling_america",
        baseUrl: "https://www.loc.gov/collections/chronicling-america/?fa=partof:pennsylvania",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toMatch(/[?&]dl=page(&|$)/);
    });
  });

  describe("baseUrl treats empty/whitespace-only the same as absent (issue #1980 review)", () => {
    it("falls back to the site-wide URL when baseUrl is an empty string", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.ancestry.com/search/?name=Patrick_Flynn");
    });

    it("falls back to the site-wide URL when baseUrl is whitespace-only", () => {
      const r = buildExternalSearchUrl({
        site: "myheritage",
        baseUrl: "   ",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url.startsWith("https://www.myheritage.com/research?")).toBe(true);
      expect(r.url).not.toMatch(/^\s/);
    });

    it("digital_newspaper_archive still requires a real baseUrl — an empty string does not satisfy it", () => {
      const r = buildExternalSearchUrl({
        site: "digital_newspaper_archive",
        baseUrl: "",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("base_url_required");
    });
  });

  describe("digital_newspaper_archive requires baseUrl", () => {
    it("rejects with base_url_required when baseUrl is omitted", () => {
      const r = buildExternalSearchUrl({
        site: "digital_newspaper_archive",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("base_url_required");
    });

    it("never invents a facet or date parameter even when supplied", () => {
      const r = buildExternalSearchUrl({
        site: "digital_newspaper_archive",
        baseUrl: "https://newspapers.lib.utah.edu/search",
        attributes: {
          givenName: "Patrick",
          surname: "Flynn",
          searchStartYear: 1900,
          searchEndYear: 1910,
          usState: "utah",
        },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://newspapers.lib.utah.edu/search?q=Patrick+Flynn");
    });
  });

  describe("last_seen (Last Seen, informationwanted.org)", () => {
    const LS = "https://informationwanted.org/items/browse";
    const RACHEL = { givenName: "Rachel", surname: "Rogers" };

    it("sends the name in `search`, the parameter the site reads — never `q`", () => {
      const r = buildExternalSearchUrl({ site: "last_seen", attributes: RACHEL });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(`${LS}?search=Rachel+Rogers`);
      expect(r.access).toBe("free_bot_protected");
      expect(r.notes.some((n) => /given name only/.test(n))).toBe(true);
    });

    it("joins keywords into the same field", () => {
      const r = buildExternalSearchUrl({
        site: "last_seen",
        attributes: { surname: "Sanders", keywords: "Lancaster" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(`${LS}?search=Sanders+Lancaster`);
    });

    it("adds no year or place parameter and notes both as unused", () => {
      const r = buildExternalSearchUrl({
        site: "last_seen",
        attributes: { ...RACHEL, birthYear: 1849, birthPlace: "Virginia" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(`${LS}?search=Rachel+Rogers`);
      expect(r.notes.some((n) => n.includes("'birthYear'"))).toBe(true);
      expect(r.notes.some((n) => n.includes("'birthPlace'"))).toBe(true);
    });

    it("refuses as no_attributes with no name and no keywords", () => {
      const r = buildExternalSearchUrl({ site: "last_seen", attributes: { birthYear: 1849 } });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("no_attributes");
    });

    it.each([
      "https://informationwanted.org/",
      "https://informationwanted.org",
      "https://www.informationwanted.org/",
      "http://informationwanted.org/",
    ])("swaps the home page %s, as external_links_search lists it, for the search page", (root) => {
      const r = buildExternalSearchUrl({ site: "last_seen", baseUrl: root, attributes: RACHEL });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(`${LS}?search=Rachel+Rogers`);
      expect(r.notes.some((n) => /no other page of the site searches/.test(n))).toBe(true);
      expect(r.notes.some((n) => /http:/.test(n))).toBe(false);
    });

    it.each([
      "https://informationwanted.org/items/show/1057",
      "https://informationwanted.org/exhibits/show/example",
      "https://informationwanted.org/search",
    ])("swaps another page of the site, %s, which ignores search, for the search page", (page) => {
      const r = buildExternalSearchUrl({ site: "last_seen", baseUrl: page, attributes: RACHEL });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(`${LS}?search=Rachel+Rogers`);
      expect(r.notes.some((n) => /no other page of the site searches/.test(n))).toBe(true);
    });

    it("uses a search-page baseUrl as given, with no swap note", () => {
      const r = buildExternalSearchUrl({
        site: "last_seen",
        baseUrl: `${LS}?sort_field=added`,
        attributes: RACHEL,
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(`${LS}?sort_field=added&search=Rachel+Rogers`);
      expect(r.notes.some((n) => /no other page of the site searches/.test(n))).toBe(false);
    });

    it("refuses the replay's call: digital_newspaper_archive on Last Seen's host names last_seen", () => {
      const r = buildExternalSearchUrl({
        site: "digital_newspaper_archive",
        baseUrl: LS,
        attributes: { surname: "Rogers" },
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("invalid_base_url");
      expect(r.errors.join(" ")).toContain('site: "last_seen"');
    });
  });

  describe("unsupported site", () => {
    it("names exactly the twenty-one supported sites", () => {
      const r = buildExternalSearchUrl({
        site: "wiewaswie",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("unsupported_site");
      if (r.reason !== "unsupported_site") return;
      expect(r.supportedSites.sort()).toEqual(
        [
          "ancestry",
          "chronicling_america",
          "digital_newspaper_archive",
          "findagrave",
          "findmypast",
          "myheritage",
          "newspapers",
          "archives_gov",
          "archive_org",
          "billiongraves",
          "digitalarkivet",
          "antenati",
          "library_archives_canada",
          "american_ancestors",
          "italian_genealogy",
          "archion",
          "matricula",
          "openarch",
          "blm_glo",
          "geneteka",
          "last_seen",
        ].sort(),
      );
    });

    it("every advertised supported site builds without throwing (issue #1980 review)", () => {
      // Reproduces the review finding's actual failure mode directly: before
      // the fix, SUPPORTED_SITES was derived from the full `external_site`
      // enum, which already carries room for 14 follow-up sites this tool
      // has no `siteWideParams` case for (the review's own repro appended
      // "fold3" to that enum and got a live `TypeError` on
      // `Object.values(undefined)`). This loop is the general form: call the
      // PUBLIC API for every site this tool currently advertises as
      // supported, with only a name supplied (plus the required `baseUrl` for
      // `digital_newspaper_archive`), and assert none of them throws. A
      // future site added to `SUPPORTED_SITES` with no matching
      // `siteWideParams` case reproduces the exact crash this guards against.
      const supportedSites = (() => {
        const r = buildExternalSearchUrl({ site: "not-a-real-site", attributes: {} });
        if (r.ok) throw new Error("expected unsupported_site");
        if (r.reason !== "unsupported_site") throw new Error(`expected unsupported_site, got ${r.reason}`);
        return r.supportedSites;
      })();
      expect(supportedSites.length).toBeGreaterThan(0);
      for (const site of supportedSites) {
        expect(() =>
          buildExternalSearchUrl({
            site,
            baseUrl: site === "digital_newspaper_archive" ? "https://example.org/search" : undefined,
            attributes: { givenName: "Patrick", surname: "Flynn" },
          }),
        ).not.toThrow();
      }
    });

    it("SUPPORTED_SITES is a subset of the shared external_site enum (one-directional drift check)", () => {
      // Not derived from the enum (see the comment above SUPPORTED_SITES's
      // declaration) — this test is what still catches a spelling drift or
      // rename between this file and the shared enum, without the crash risk
      // of deriving supported-sites FROM a schema that may list more sites
      // than this tool has implementations for.
      const r = buildExternalSearchUrl({ site: "not-a-real-site", attributes: {} });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("unsupported_site");
      if (r.reason !== "unsupported_site") return;
      const enumValues = new Set<string>(
        JSON.parse(readFileSync(fileURLToPath(new URL("../../../../../docs/specs/schemas/enums.schema.json", import.meta.url)), "utf8"))
          .$defs.external_site.enum,
      );
      for (const site of r.supportedSites) {
        expect(enumValues.has(site), `${site} is not in the shared external_site enum`).toBe(true);
      }
    });
  });

  describe("no_attributes", () => {
    it("rejects a site whose every own parameter is absent from attributes", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        attributes: { eventYear: 1900 },
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("no_attributes");
    });

    it("treats an empty string the same as absent", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        attributes: { birthPlace: "" },
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("no_attributes");
    });
  });

  describe("empty strings and non-finite numbers are treated as absent", () => {
    it("an empty birthPlace does not reach the URL as birthplace=", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        attributes: { givenName: "Patrick", surname: "Flynn", birthPlace: "" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).not.toMatch(/birthplace=/);
    });

    it("an empty birthPlace falls through to the documented deathPlace fallback (antenati)", () => {
      const r = buildExternalSearchUrl({
        site: "antenati",
        attributes: { givenName: "Patrick", surname: "Flynn", birthPlace: "", deathPlace: "Ireland" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toMatch(/localita=Ireland/);
    });

    it("rejects NaN, Infinity, and out-of-range/fractional years", () => {
      for (const bad of [NaN, Infinity, -Infinity, 1e21, 1845.7]) {
        const r = buildExternalSearchUrl({
          site: "ancestry",
          attributes: { givenName: "Patrick", surname: "Flynn", birthYear: bad },
        });
        expect(r.ok, `birthYear=${bad}`).toBe(true);
        if (!r.ok) continue;
        expect(r.url, `birthYear=${bad}`).not.toMatch(/birth=/);
      }
    });

    it("a two-ended date window with one invalid end omits dates entirely, rather than shipping NaN (issue #1980 review)", () => {
      for (const bad of [NaN, Infinity, -Infinity, 1e21, 1845.7, -1]) {
        const r = buildExternalSearchUrl({
          site: "chronicling_america",
          attributes: {
            givenName: "Patrick",
            surname: "Flynn",
            searchStartYear: bad,
            searchEndYear: 1910,
          },
        });
        expect(r.ok, `searchStartYear=${bad}`).toBe(true);
        if (!r.ok) continue;
        expect(r.url, `searchStartYear=${bad}`).not.toMatch(/dates=/);
      }
    });
  });

  describe("a supplied attribute the target site doesn't read is noted, not silently dropped", () => {
    it("flags deathYear supplied to chronicling_america", () => {
      const r = buildExternalSearchUrl({
        site: "chronicling_america",
        attributes: { givenName: "Patrick", surname: "Flynn", deathYear: 1908 },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.notes.some((n) => n.includes("'deathYear'") && n.includes("chronicling_america"))).toBe(true);
    });

    it("does not flag an attribute the site does read", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        attributes: { givenName: "Patrick", surname: "Flynn", birthYear: 1845 },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.notes.some((n) => n.includes("birthYear"))).toBe(false);
    });
  });

  describe("relative names, partial", () => {
    it("joins from whichever half of a relative's name is present", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        attributes: { givenName: "Patrick", surname: "Flynn", fatherGivenName: "Michael" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      // Positional: a lone given name keeps its underscore so it stays in the
      // given-name slot (`father=Michael_`), not Ancestry's surname slot.
      expect(r.url).toMatch(/father=Michael_(&|$)/);
    });
  });

  describe("FindMyPast unscoped-by-year note", () => {
    it("still succeeds but notes the missing year", () => {
      const r = buildExternalSearchUrl({
        site: "findmypast",
        attributes: { givenName: "Patrick", surname: "Flynn", birthPlace: "Ireland" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.notes.some((n) => /unscoped by year/.test(n))).toBe(true);
    });
  });

  describe("access classification (alpha feedback: FindAGrave wrongly called paywalled)", () => {
    it.each([
      ["ancestry", "subscription"],
      ["myheritage", "subscription"],
      ["findmypast", "subscription"],
      ["findagrave", "free"],
      ["newspapers", "subscription"],
      ["chronicling_america", "free_bot_protected"],
      ["archives_gov", "free"],
      ["archive_org", "free"],
      ["billiongraves", "free"],
      ["digitalarkivet", "free"],
      ["antenati", "free"],
      // Free to search, but Cloudflare challenges an automated fetch: measured
      // 2026-09-15, HTTP 403 with `cf-mitigated: challenge` on the results URL,
      // /eng and /, under three different user agents (review round 5). Same
      // measurement that puts chronicling_america in this tier.
      ["library_archives_canada", "free_bot_protected"],
      ["american_ancestors", "free"],
      ["italian_genealogy", "free"],
      // No challenge (HTTP 200, no cf-mitigated, from four check-host.net
      // regions and a rendering proxy, measured 2026-10-22), but the site
      // TCP-drops some source ranges outright — a blocked capture must narrate
      // as expected, which is this tier's purpose.
      ["openarch", "free_bot_protected"],
      // No login and no challenge page in a real browser or a private window
      // (measured 2026-11-11, spec §10).
      ["blm_glo", "free"],
      // A human-only BitNinja CAPTCHA to a scripted fetch (measured 2026-12-21, spec §10.3).
      ["last_seen", "free_bot_protected"],
    ] as const)("%s reports access %s", (site, access) => {
      const r = buildExternalSearchUrl({
        site,
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.access).toBe(access);
    });

    it("digital_newspaper_archive reports free_bot_protected", () => {
      const r = buildExternalSearchUrl({
        site: "digital_newspaper_archive",
        baseUrl: "https://newspapers.lib.utah.edu/search",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.access).toBe("free_bot_protected");
    });

    it("digital_newspaper_archive hedges the access value it cannot verify", () => {
      // The host check refuses another SUPPORTED site's domain, but every other
      // host falls through to the class default — measured 2026-09-15 returning
      // free_bot_protected for genealogybank.com, newspaperarchive.com,
      // newsbank.com and britishnewspaperarchive.co.uk, all subscription
      // archives. SKILL.md tells the model never to raise access for a site
      // reported free, so the hedge has to ride with the value (review round 5).
      const r = buildExternalSearchUrl({
        site: "digital_newspaper_archive",
        baseUrl: "https://www.genealogybank.com/explore/newspapers/all/usa",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.access).toBe("free_bot_protected");
      expect(r.notes.some((n) => /NOT checked against this archive/.test(n))).toBe(true);
    });

    it("searchYear shares isFourDigitYear's bound instead of a second rule", () => {
      // `/^\d{4}(-\d{4})?$/` alone admits 0000-0999, which the numeric year
      // fields reject — two rules where the file's own comment claims one
      // (review round 5).
      for (const bad of ["0000", "0999", "0500-0999", "0999-1850"]) {
        const r = buildExternalSearchUrl({
          site: "newspapers",
          attributes: { surname: "Flynn", searchYear: bad },
        });
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.url).not.toContain("date-start=");
        expect(r.notes.some((n) => /'searchYear' was supplied but is not a plain year/.test(n))).toBe(true);
      }
      // The legitimate direction still passes.
      for (const good of ["1000", "1880", "1880-1905", "9999"]) {
        const r = buildExternalSearchUrl({
          site: "newspapers",
          attributes: { surname: "Flynn", searchYear: good },
        });
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        const [from, to] = good.split("-");
        expect(r.url).toContain(`date-start=${from}&date-end=${to ?? from}`);
      }
    });

    it("coerces a numeric searchYear, the mirror of the numeric-string coercion", () => {
      // `yearOrRange` reads through `str()`, so a number was not a string and
      // the entire `dr_year` window silently vanished — the search then ran
      // whole-corpus while every sibling year field accepts a number. That is
      // the same silent-widening the inverted-range rejection exists to stop.
      const r = buildExternalSearchUrl({
        site: "newspapers",
        attributes: { surname: "Flynn", searchYear: 1880 as unknown as string },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toContain("date-start=1880&date-end=1880");
      expect(r.notes.some((n) => /'searchYear'/.test(n))).toBe(false);

      // The other direction: out of band, non-integer and negative stay
      // wrong-typed and keep their note rather than being coerced into a year.
      for (const bad of [999, 99999, 1880.5, -1880]) {
        const badResult = buildExternalSearchUrl({
          site: "newspapers",
          attributes: { surname: "Flynn", searchYear: bad as unknown as string },
        });
        expect(badResult.ok).toBe(true);
        if (!badResult.ok) return;
        expect(badResult.url).not.toContain("date-start=");
        expect(badResult.notes.some((n) => /'searchYear' was supplied but/.test(n))).toBe(true);
      }
    });

    it("american_ancestors is 'free' but still notes the results-viewing caveat", () => {
      // "free" alone would repeat the FindAGrave failure mode in the other
      // direction if it implied a subscription never matters here — the
      // permanent note carries the nuance the 3-value enum can't.
      const r = buildExternalSearchUrl({
        site: "american_ancestors",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.access).toBe("free");
      expect(r.notes.some((n) => /subscription may still be required to view full results/.test(n))).toBe(true);
    });
  });

  describe("null-safety and invalid-value notes (review findings, 2026-09-13)", () => {
    it("treats a null string attribute as absent instead of crashing", () => {
      // `str()` previously checked `!== undefined` only; a model emitting
      // `null` for a field it doesn't know reached `.length` on `null` and
      // threw. Reproduced live across 11 of the tool's string attributes.
      expect(() =>
        buildExternalSearchUrl({
          site: "ancestry",
          attributes: { givenName: "Patrick", surname: "Flynn", birthPlace: null as any },
        }),
      ).not.toThrow();
      const r = buildExternalSearchUrl({
        site: "ancestry",
        attributes: { givenName: "Patrick", surname: "Flynn", birthPlace: null as any },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).not.toContain("birthplace=");
    });

    it("treats a null year attribute as absent instead of a stray param", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        attributes: { givenName: "Patrick", surname: "Flynn", birthYear: null as any },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).not.toContain("birth=");
    });

    it("notes a recognized string key supplied with the wrong type, not just an unrecognized one", () => {
      // A recognized key of the wrong type reached the same silent
      // `undefined` as an absent one — 89 cases across every site×key
      // combination in the review, 76 with an empty notes array.
      const r = buildExternalSearchUrl({
        site: "ancestry",
        attributes: { givenName: "Patrick", surname: "Flynn", birthPlace: 12345 as any },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).not.toContain("birthplace=");
      expect(r.notes.some((n) => /'birthPlace' was supplied but is not a usable string/.test(n))).toBe(true);
    });

    it("notes a recognized year key supplied out of range, not just an absent one", () => {
      const r = buildExternalSearchUrl({
        site: "findmypast",
        attributes: { givenName: "Patrick", surname: "Flynn", eventYear: 99999 },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).not.toContain("eventyear=");
      expect(r.notes.some((n) => /'eventYear' was supplied but is not a valid year/.test(n))).toBe(true);
      // The presence-vs-validity bug: this exact case (an invalid eventYear,
      // no birthYear) must still warn the search is unscoped by year — an
      // earlier version's `!== undefined` check treated 99999 as "present"
      // and suppressed the warning.
      expect(r.notes.some((n) => /unscoped by year/.test(n))).toBe(true);
    });

    it("notes a half-supplied Chronicling America date window", () => {
      const r = buildExternalSearchUrl({
        site: "chronicling_america",
        attributes: { givenName: "Patrick", surname: "Flynn", searchStartYear: 1880 },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).not.toContain("dates=");
      expect(r.notes.some((n) => /must both be supplied for a dates window/.test(n))).toBe(true);
    });

    it("notes a Chronicling America window whose one end is null — presence is not validity (review finding)", () => {
      const r = buildExternalSearchUrl({
        site: "chronicling_america",
        attributes: { givenName: "Patrick", surname: "Flynn", searchStartYear: null as any, searchEndYear: 1910 },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).not.toContain("dates=");
      expect(r.notes.some((n) => /must both be supplied for a dates window/.test(n))).toBe(true);
    });

    it("notes a Chronicling America window whose one end is out of range, not just absent (review finding)", () => {
      const r = buildExternalSearchUrl({
        site: "chronicling_america",
        attributes: { givenName: "Patrick", surname: "Flynn", searchStartYear: 1880, searchEndYear: 99999 },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).not.toContain("dates=");
      expect(r.notes.some((n) => /must both be supplied for a dates window/.test(n))).toBe(true);
    });

    it("notes a wrong-typed usState instead of dropping it silently (review finding)", () => {
      // usState was the one recognized key in none of the old type Sets, so a
      // number here vanished from the URL with an empty notes array.
      const r = buildExternalSearchUrl({
        site: "chronicling_america",
        attributes: { givenName: "Patrick", surname: "Flynn", usState: 12 as any },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).not.toContain("fa=");
      expect(r.notes.some((n) => /'usState' was supplied but is not a usable string/.test(n))).toBe(true);
    });

    it("rejects a year below 1000 with a note, matching the shared isFourDigitYear bound", () => {
      const r = buildExternalSearchUrl({
        site: "antenati",
        attributes: { givenName: "Pietro", surname: "Rossi", birthYear: 950 },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).not.toContain("anno=");
      expect(r.notes.some((n) => /'birthYear' was supplied but is not a valid year/.test(n))).toBe(true);
    });

    it("trims a whitespace-padded baseUrl instead of shipping the padding into the URL (review finding)", () => {
      // `new URL()` strips the padding itself, so the untrimmed string passed
      // isHttpUrl while appendToBaseUrl's substring slicing kept the spaces.
      const r = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "  https://www.ancestry.com/search/collections/8054/  ",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.ancestry.com/search/collections/8054/?name=Patrick_Flynn");
    });
  });

  describe("second review round (2026-09-14)", () => {
    it("trims padding on string attributes so it never reaches the URL as an encoded plus", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        attributes: { givenName: " Patrick ", surname: "Flynn ", birthPlace: " Ireland" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.ancestry.com/search/?name=Patrick_Flynn&birthplace=Ireland");
    });

    it("keeps Ancestry's positional underscore when one half of a pair is absent", () => {
      // `name=Flynn` is a given-name search on Ancestry; a surname-only search
      // is `name=_Flynn`, as the hand-filled template always produced.
      const r = buildExternalSearchUrl({
        site: "ancestry",
        attributes: { surname: "Flynn", residencePlace: "Pennsylvania" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.ancestry.com/search/?name=_Flynn&residence=_Pennsylvania");
    });

    it("rejects a FindMyPast call carrying only a tuning knob — a knob without its slot is not a search", () => {
      const r = buildExternalSearchUrl({ site: "findmypast", attributes: { birthYearOffset: 2 } });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("no_attributes");
    });

    it("notes a FindMyPast knob supplied without its slot on an otherwise valid call", () => {
      const r = buildExternalSearchUrl({
        site: "findmypast",
        attributes: { givenName: "Patrick", surname: "Flynn", birthYearOffset: 2 },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).not.toContain("yearofbirth_offset=");
      expect(r.notes.some((n) => /'birthYearOffset' has no effect without birthYear/.test(n))).toBe(true);
    });

    it("lets a FindMyPast marriage search name its place through keywordsplace", () => {
      const r = buildExternalSearchUrl({
        site: "findmypast",
        attributes: { givenName: "Patrick", surname: "Flynn", eventYear: 1870, marriagePlace: "Schuylkill County, Pennsylvania" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toContain("keywordsplace=Schuylkill+County%2C+Pennsylvania");
      expect(r.notes.some((n) => /'marriagePlace' is not used/.test(n))).toBe(false);
    });

    it("notes a supplied attribute shadowed by a site's single-field fallback", () => {
      const r = buildExternalSearchUrl({
        site: "antenati",
        attributes: { givenName: "Giovanni", surname: "Strada", birthYear: 1850, deathYear: 1910, birthPlace: "Milano", deathPlace: "Torino" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toContain("anno=1850");
      expect(r.url).toContain("localita=Milano");
      expect(r.notes.some((n) => /'deathYear' is not used by antenati when birthYear is supplied/.test(n))).toBe(true);
      expect(r.notes.some((n) => /'deathPlace' is not used by antenati when birthPlace is supplied/.test(n))).toBe(true);
    });

    it("notes every attribute of openarch's losing events — and never the winning event's own", () => {
      const r = buildExternalSearchUrl({
        site: "openarch",
        attributes: {
          givenName: "Maijert",
          surname: "Zwaan",
          marriageYear: 1827,
          marriagePlace: "Rijnsburg",
          birthYear: 1802,
          deathPlace: "Katwijk",
        },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      // Marriage wins whole: the birth year must NOT period-filter the
      // marriage search, and nothing but the name+period reaches the URL.
      expect(r.url).toContain("name=Maijert+Zwaan+1827-1827");
      expect(r.url).not.toContain("1802");
      expect(r.url).not.toContain("Katwijk");
      expect(r.notes.some((n) => /'birthYear' is not used by openarch when marriage attributes are supplied/.test(n))).toBe(true);
      expect(r.notes.some((n) => /'deathPlace' is not used by openarch when marriage attributes are supplied/.test(n))).toBe(true);
      // The winning event's own attributes are USED (period + guidance note),
      // so a "not used" note naming them would be false.
      expect(r.notes.some((n) => /'marriageYear' is not used/.test(n))).toBe(false);
      expect(r.notes.some((n) => /'marriagePlace' is not used/.test(n))).toBe(false);
    });

    it("notes when this call's value replaces one already in the curated baseUrl", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "https://www.ancestry.com/search/collections/8054/?name=John_Smith",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.ancestry.com/search/collections/8054/?name=Patrick_Flynn");
      expect(r.notes.some((n) => /'name' already in baseUrl was replaced/.test(n))).toBe(true);
    });

    it("applies no Chronicling America window when the start year is after the end year", () => {
      const r = buildExternalSearchUrl({
        site: "chronicling_america",
        attributes: { givenName: "Patrick", surname: "Flynn", searchStartYear: 1910, searchEndYear: 1900 },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).not.toContain("dates=");
      expect(r.notes.some((n) => /searchStartYear is after searchEndYear/.test(n))).toBe(true);
    });

    it("refuses a Chronicling America window entirely outside the 1798–1963 corpus", () => {
      const r = buildExternalSearchUrl({
        site: "chronicling_america",
        attributes: { givenName: "John", surname: "Flynn", searchStartYear: 1970, searchEndYear: 1975 },
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("outside_coverage");
      expect(r.errors.join(" ")).toMatch(/1798–1963/);
    });

    it("notes a Chronicling America window that only partly overlaps the corpus", () => {
      const r = buildExternalSearchUrl({
        site: "chronicling_america",
        attributes: { givenName: "John", surname: "Flynn", searchStartYear: 1960, searchEndYear: 1970 },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toContain("dates=1960%2F1970");
      expect(r.notes.some((n) => /extends past the 1798–1963 page corpus/.test(n))).toBe(true);
    });

    it("rejects a baseUrl whose host belongs to a different site", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "https://www.myheritage.com/research?collection=123",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("invalid_base_url");
      expect(r.errors.join(" ")).toMatch(/does not belong to ancestry/);
    });

    it("rejects the retired chroniclingamerica.loc.gov host, whose parameters are ignored", () => {
      const r = buildExternalSearchUrl({
        site: "chronicling_america",
        baseUrl: "https://chroniclingamerica.loc.gov/search/pages/results/?state=Pennsylvania",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("invalid_base_url");
      expect(r.errors.join(" ")).toMatch(/retired/);
    });

    it("accepts a curated baseUrl on a sibling subdomain or the UK variant of the site", () => {
      const sub = buildExternalSearchUrl({
        site: "american_ancestors",
        baseUrl: "https://www.americanancestors.org/search/database-search",
        attributes: { surname: "Flynn" },
      });
      expect(sub.ok).toBe(true);
      const uk = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "https://www.ancestry.co.uk/search/collections/8054/",
        attributes: { surname: "Flynn" },
      });
      expect(uk.ok).toBe(true);
    });

    it("rejects a non-string baseUrl instead of throwing", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: ["https://www.ancestry.com/search/"] as any,
        attributes: { surname: "Flynn" },
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("invalid_base_url");
      expect(r.errors.join(" ")).toMatch(/must be a string; got array/);
    });

    it("coerces a JSON-stringified attributes object instead of reporting no_attributes", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        attributes: JSON.stringify({ givenName: "Patrick", surname: "Flynn" }) as any,
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.ancestry.com/search/?name=Patrick_Flynn");
    });

    it("names the shape problem when attributes is not an object at all", () => {
      const r = buildExternalSearchUrl({ site: "ancestry", attributes: 42 as any });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("no_attributes");
      expect(r.errors.join(" ")).toMatch(/attributes must be an object; got number/);
    });

    it("carries the attribute notes into a no_attributes error so the caller learns why", () => {
      const r = buildExternalSearchUrl({ site: "ancestry", attributes: { birthYear: 99999 } });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("no_attributes");
      expect(r.errors.some((e) => /'birthYear' was supplied but is not a valid year/.test(e))).toBe(true);
    });

    it("coerces a numeric string in a year attribute the way research_log_append coerces resultsExamined", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        attributes: { givenName: "Patrick", surname: "Flynn", birthYear: "1845" as any },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toContain("birth=1845");
    });

    it("emits each site's standing note from the tool, not from skill prose", () => {
      const grave = buildExternalSearchUrl({ site: "findagrave", attributes: { givenName: "Patrick", surname: "Flynn" } });
      expect(grave.ok).toBe(true);
      if (!grave.ok) return;
      expect(grave.notes.some((n) => /user-contributed — a lead, not proof/.test(n))).toBe(true);
      const dna = buildExternalSearchUrl({
        site: "digital_newspaper_archive",
        baseUrl: "https://newspapers.lib.utah.edu/search",
        attributes: { keywords: "obituary" },
      });
      expect(dna.ok).toBe(true);
      if (!dna.ok) return;
      expect(dna.url).toBe("https://newspapers.lib.utah.edu/search?q=obituary");
      expect(dna.notes.some((n) => /no date filter/.test(n))).toBe(true);
    });

    it("names null and array attributes precisely in the no_attributes error", () => {
      const nul = buildExternalSearchUrl({ site: "ancestry", attributes: null as any });
      expect(nul.ok).toBe(false);
      if (nul.ok) return;
      expect(nul.errors.join(" ")).toMatch(/attributes must be an object; got null/);
      const arr = buildExternalSearchUrl({ site: "ancestry", attributes: [] as any });
      expect(arr.ok).toBe(false);
      if (arr.ok) return;
      expect(arr.errors.join(" ")).toMatch(/attributes must be an object; got array/);
    });

    it("notes a replaced curated key once even when the curated query repeats it", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "https://www.ancestry.com/search/collections/8054/?name=A_B&name=C_D",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.ancestry.com/search/collections/8054/?name=Patrick_Flynn");
      expect(r.notes.filter((n) => /'name' already in baseUrl/.test(n))).toHaveLength(1);
    });

    it("reads the state out of a comma-qualified place string, as research.json stores it", () => {
      const r = buildExternalSearchUrl({
        site: "chronicling_america",
        attributes: { surname: "Flynn", usState: "Schuylkill, Pennsylvania, United States" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toContain("fa=location_state:pennsylvania");
      expect(r.url).not.toContain("%2C");
    });

    it("resolves the state from the right, so a finer unit sharing a state's name cannot win", () => {
      // "Indiana, Pennsylvania" is a borough IN Pennsylvania, and "Washington,
      // District of Columbia" a city in DC — a left-to-right scan scoped both
      // to the wrong state with no note.
      for (const [usState, expected] of [
        ["Indiana, Pennsylvania, United States", "pennsylvania"],
        ["Washington, District of Columbia, United States", "district+of+columbia"],
        ["Kansas City, Missouri, United States", "missouri"],
      ] as const) {
        const r = buildExternalSearchUrl({
          site: "chronicling_america",
          attributes: { surname: "Flynn", usState },
        });
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.url).toContain(`fa=location_state:${expected}`);
      }
    });

    it("resolves a punctuated D.C. rather than falling through to Washington state", () => {
      // The right-to-left scan above exists to stop exactly this, and a full
      // stop defeated it: "d.c." missed the abbreviation table, the scan fell
      // through to the broader segment, and a District of Columbia newspaper
      // search silently scoped to Washington STATE. Its nil then reads to a
      // genealogist as evidence the paper carried nothing.
      for (const usState of ["Washington, D.C.", "Washington, D. C.", "DC", "District of Columbia"]) {
        const r = buildExternalSearchUrl({
          site: "chronicling_america",
          attributes: { surname: "Flynn", usState },
        });
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.url).toContain("fa=location_state:district+of+columbia");
      }
      // The other direction: the state of Washington must still be itself, and
      // the right-to-left precedence must survive the punctuation handling.
      for (const [usState, expected] of [
        ["Washington", "washington"],
        ["Seattle, Washington, United States", "washington"],
        ["Indiana, Pennsylvania, United States", "pennsylvania"],
      ] as const) {
        const r = buildExternalSearchUrl({
          site: "chronicling_america",
          attributes: { surname: "Flynn", usState },
        });
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.url).toContain(`fa=location_state:${expected}`);
      }
    });

    it("no_attributes carries the per-site diagnostics, not just attribute notes", () => {
      // The branch's own comment promises the notes ride in `errors` so the
      // caller learns WHY nothing landed — but siteNotes() was pushed after the
      // early return, so an inverted window came back as a bare "no attributes
      // supplied", which reads as "you sent none" for a call that sent two.
      const r = buildExternalSearchUrl({
        site: "chronicling_america",
        attributes: { searchStartYear: 1905, searchEndYear: 1880 },
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("no_attributes");
      expect(r.errors.some((e) => /searchStartYear is after searchEndYear/.test(e))).toBe(true);
    });

    it("emits no state facet, with a note, when usState names no US state", () => {
      for (const usState of ["constructor", "Ontario, Canada"]) {
        const r = buildExternalSearchUrl({
          site: "chronicling_america",
          attributes: { surname: "Flynn", usState },
        });
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.url).not.toContain("fa=");
        expect(r.notes.some((n) => /'usState' names no US state/.test(n))).toBe(true);
      }
    });

    it("keeps a ';'-joined group's other parameters when the group leads with sid", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "https://www.ancestry.com/search/?sid=abc;gsfn=Keepme;gsln=Also",
        attributes: { surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.ancestry.com/search/?gsfn=Keepme;gsln=Also&name=_Flynn");
    });

    it("rejects an inverted searchYear range, as the Chronicling America window does", () => {
      const r = buildExternalSearchUrl({
        site: "newspapers",
        attributes: { surname: "Flynn", searchYear: "1905-1880" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).not.toContain("date-start=");
      expect(r.notes.some((n) => /'searchYear' was supplied but is not a plain year or ordered hyphenated range/.test(n))).toBe(true);
    });

    it("emits Chronicling America's state as the fa= facet with a postal abbreviation expanded (round-4 B1)", () => {
      // The bare location_state= parameter measured as a no-op on the live
      // site; only the facet form filters, and only on the full lowercase name.
      const r = buildExternalSearchUrl({
        site: "chronicling_america",
        attributes: { givenName: "Patrick", surname: "Flynn", usState: "NY" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toContain("fa=location_state:new+york");
      expect(r.url).not.toContain("location_state=");
    });

    it("refuses a digital_newspaper_archive baseUrl on another supported site's own domain (round-4 B3)", () => {
      const r = buildExternalSearchUrl({
        site: "digital_newspaper_archive",
        baseUrl: "https://www.newspapers.com/search/",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("invalid_base_url");
      expect(r.errors.join(" ")).toMatch(/newspapers'?s own domain/);
    });

    it("matches a curated host on the site's registrable domain, never on a bare registry suffix", () => {
      const suffix = buildExternalSearchUrl({
        site: "library_archives_canada",
        baseUrl: "https://gc.ca/anything",
        attributes: { surname: "Flynn" },
      });
      expect(suffix.ok).toBe(false);
      const sibling = buildExternalSearchUrl({
        site: "library_archives_canada",
        baseUrl: "https://www.bac-lac.gc.ca/eng/census/Pages/census.aspx",
        attributes: { surname: "Flynn" },
      });
      expect(sibling.ok).toBe(true);
    });

    it("compares curated keys decoded, so a percent-encoded key is still overridden once", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "https://www.ancestry.com/search/collections/8054/?birt%68=1800",
        attributes: { givenName: "Patrick", surname: "Flynn", birthYear: 1845 },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.ancestry.com/search/collections/8054/?name=Patrick_Flynn&birth=1845");
      expect(r.notes.some((n) => /'birth' already in baseUrl was replaced/.test(n))).toBe(true);
    });

    it("replaces a ';'-joined group's colliding member and keeps the rest", () => {
      // Two rules meet here. The group's OTHER members survive — that is the
      // round-4 fix, and dropping the whole group is what it was written to
      // stop. But the colliding member is replaced, not kept: this previously
      // shipped `birth` twice, where a duplicate is parser-dependent and a
      // first-wins site runs the CURATED value while the log records this
      // call's, so the researcher gets someone else's results under this
      // person's entry.
      const r = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "https://www.ancestry.com/search/collections/8054/?birth=1800;name=X",
        attributes: { birthYear: 1850 },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe("https://www.ancestry.com/search/collections/8054/?name=X&birth=1850");
      expect(r.notes.some((n) => /'birth' already in baseUrl was replaced/.test(n))).toBe(true);
    });

    it("treats a ';'-joined collision exactly like an '&'-joined one", () => {
      // The defect this closes was an inconsistency, not a missing feature:
      // the same curated URL behaved two ways depending only on which
      // separator it happened to use. Asserted as byte-equality so the two
      // paths cannot drift apart again.
      const attributes = { surname: "Flynn" } as const;
      const semi = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "https://www.ancestry.com/search/?name=Smith;dbid=8054",
        attributes,
      });
      const amp = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "https://www.ancestry.com/search/?name=Smith&dbid=8054",
        attributes,
      });
      expect(semi.ok && amp.ok).toBe(true);
      if (!semi.ok || !amp.ok) return;
      expect(semi.url).toBe(amp.url);
      expect(semi.url).toBe("https://www.ancestry.com/search/?dbid=8054&name=_Flynn");
    });

    it("rejects a searchYear that is neither a plain year nor a hyphenated range", () => {
      const bad = buildExternalSearchUrl({
        site: "newspapers",
        attributes: { givenName: "Patrick", surname: "Flynn", searchYear: "banana" },
      });
      expect(bad.ok).toBe(true);
      if (!bad.ok) return;
      expect(bad.url).not.toContain("date-start=");
      expect(bad.notes.some((n) => /'searchYear' was supplied but is not a plain year or ordered hyphenated range/.test(n))).toBe(true);
      const range = buildExternalSearchUrl({
        site: "newspapers",
        attributes: { givenName: "Patrick", surname: "Flynn", searchYear: "1880-1905" },
      });
      expect(range.ok).toBe(true);
      if (!range.ok) return;
      expect(range.url).toContain("date-start=1880&date-end=1905");
    });

    it("notes an http: baseUrl, which the desktop viewer does not open", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "http://www.ancestry.com/search/collections/8054/",
        attributes: { surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.notes.some((n) => /uses http:/.test(n))).toBe(true);
    });

    it("coerces only a plain decimal numeric string, not a hex or exponent literal", () => {
      const hex = buildExternalSearchUrl({
        site: "ancestry",
        attributes: { givenName: "Patrick", surname: "Flynn", birthYear: "0x733" as any },
      });
      expect(hex.ok).toBe(true);
      if (!hex.ok) return;
      expect(hex.url).not.toContain("birth=");
      expect(hex.notes.some((n) => /'birthYear' was supplied but is not a valid year/.test(n))).toBe(true);
    });

    it("rejects a non-negative-integer birthYearOffset/placeProximityMiles rather than sharing the year bound", () => {
      const r = buildExternalSearchUrl({
        site: "findmypast",
        attributes: { givenName: "Patrick", surname: "Flynn", birthYear: 1845, birthYearOffset: 9999, placeProximityMiles: -5 },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).not.toContain("yearofbirth_offset=");
      expect(r.url).not.toContain("keywordsplace_proximity=");
    });

    it("accepts a valid birthYearOffset/placeProximityMiles", () => {
      const r = buildExternalSearchUrl({
        site: "findmypast",
        attributes: { givenName: "Patrick", surname: "Flynn", birthYear: 1845, birthYearOffset: 3, birthPlace: "Ireland", placeProximityMiles: 10 },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      // Each knob rides only with its slot: the offset with yearofbirth, the
      // radius with keywordsplace.
      expect(r.url).toContain("yearofbirth_offset=3");
      expect(r.url).toContain("keywordsplace=Ireland");
      expect(r.url).toContain("keywordsplace_proximity=10");
    });
  });

  describe("baseUrl format validation (review finding, 2026-09-13)", () => {
    it("rejects a baseUrl that is not a URL at all", () => {
      const r = buildExternalSearchUrl({
        site: "digital_newspaper_archive",
        baseUrl: "Utah Digital Newspapers",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("invalid_base_url");
    });

    it("rejects a javascript: baseUrl", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "javascript:alert(1)",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("invalid_base_url");
    });

    it("rejects a data: baseUrl", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "data:text/html,<b>x</b>",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("invalid_base_url");
    });

    it("still accepts a real https baseUrl", () => {
      const r = buildExternalSearchUrl({
        site: "ancestry",
        baseUrl: "https://www.ancestry.com/search/collections/8054/",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok).toBe(true);
    });
  });

  describe("SUPPORTED_SITES reference safety (review finding, 2026-09-13)", () => {
    it("mutating a returned supportedSites array does not affect a later call", () => {
      const first = buildExternalSearchUrl({
        site: "not-a-real-site",
        attributes: { givenName: "Patrick" },
      });
      expect(first.ok).toBe(false);
      if (first.ok || first.reason !== "unsupported_site") throw new Error("expected unsupported_site");
      first.supportedSites.push("hacked-in-site");

      const second = buildExternalSearchUrl({
        site: "not-a-real-site",
        attributes: { givenName: "Patrick" },
      });
      expect(second.ok).toBe(false);
      if (second.ok || second.reason !== "unsupported_site") throw new Error("expected unsupported_site");
      expect(second.supportedSites).not.toContain("hacked-in-site");
      expect(buildExternalSearchUrlSchema.inputSchema.properties.site.enum).not.toContain("hacked-in-site");
    });
  });

  describe("browse sites: archion and matricula (spec §3.11)", () => {
    // Real pages, fetched 2026-10-01: the Baiersbronn parish (Dekanat
    // Freudenstadt, 34 registers), one of its registers in the viewer — the
    // URL the alpha tester gave in issue #2856 — and a Catholic parish in the
    // diocese of Passau.
    const BAIERSBRONN =
      "https://www.archion.de/de/alle-archive/baden-wuerttemberg/" +
      "evangelisches-archiv-baden-und-wuerttemberg-wuerttemberg/dekanat-freudenstadt/baiersbronn";
    const BAIERSBRONN_VIEWER =
      "https://www.archion.de/en/viewer/churchRegister/118272?cHash=3d6736096fd1064605ebe70d2ed9ac73";
    const AICHA_VORM_WALD = "https://data.matricula-online.eu/de/deutschland/passau/aicha-vorm-wald/";

    it("archion: the Baiersbronn parish page comes back unchanged, subscription, browse path in notes", () => {
      const r = buildExternalSearchUrl({ site: "archion", baseUrl: BAIERSBRONN, attributes: {} });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(BAIERSBRONN);
      expect(r.access).toBe("subscription");
      expect(r.notes.join(" ")).toMatch(/browse, not search/);
      expect(r.notes.join(" ")).toMatch(/Archion pass/);
      expect(r.notes.join(" ")).not.toMatch(/no parish URL/);
    });

    it("archion: a viewer URL keeps its cHash", () => {
      const r = buildExternalSearchUrl({ site: "archion", baseUrl: BAIERSBRONN_VIEWER, attributes: {} });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(BAIERSBRONN_VIEWER);
    });

    it("matricula: a Catholic parish page comes back unchanged, free", () => {
      const r = buildExternalSearchUrl({ site: "matricula", baseUrl: AICHA_VORM_WALD, attributes: {} });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(AICHA_VORM_WALD);
      expect(r.access).toBe("free");
      expect(r.notes.join(" ")).toMatch(/browse, not search/);
    });

    it("with no baseUrl: the site root and a note leading through the site's place search", () => {
      for (const [site, root, placeSearch] of [
        ["archion", "https://www.archion.de/de/", /Ortsname eingeben/],
        ["matricula", "https://data.matricula-online.eu/de/", /data\.matricula-online\.eu\/de\/suchen\/.*confirm the diocese/],
      ] as const) {
        const r = buildExternalSearchUrl({ site, attributes: {} });
        expect(r.ok, site).toBe(true);
        if (!r.ok) return;
        expect(r.url).toBe(root);
        const note = r.notes.find((n) => n.startsWith("no parish URL supplied"));
        expect(note, site).toMatch(placeSearch);
        expect(note, site).not.toMatch(/as baseUrl|locality guide/);
        expect(note, site).not.toMatch(/undefined/);
      }
    });

    it("with the site's front page as baseUrl: the same place-search note as no baseUrl", () => {
      for (const [site, baseUrl] of [
        ["matricula", "https://data.matricula-online.eu/en/"],
        ["matricula", "https://data.matricula-online.eu/de"],
        ["archion", "https://www.archion.de/de/"],
        ["archion", "https://www.archion.de/"],
      ] as const) {
        const r = buildExternalSearchUrl({ site, baseUrl, attributes: {} });
        expect(r.ok, baseUrl).toBe(true);
        if (!r.ok) return;
        const note = r.notes.find((n) => n.startsWith("no parish URL supplied"));
        expect(note, baseUrl).toMatch(/place search/);
      }
    });

    it("with a baseUrl: no place-search step, which would send the researcher to find a parish already in hand", () => {
      for (const [site, baseUrl] of [
        ["archion", BAIERSBRONN],
        ["matricula", AICHA_VORM_WALD],
      ] as const) {
        const r = buildExternalSearchUrl({ site, baseUrl, attributes: {} });
        expect(r.ok, site).toBe(true);
        if (!r.ok) return;
        expect(r.notes.join(" "), site).not.toMatch(/place search|no parish URL supplied/);
      }
    });

    it("supplied attributes are noted as unused, and the URL is still the parish page", () => {
      const r = buildExternalSearchUrl({
        site: "archion",
        baseUrl: BAIERSBRONN,
        attributes: { givenName: "Anna Maria", surname: "Haist", birthYear: 1843 },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(BAIERSBRONN);
      expect(r.notes).toContain("'givenName' is not used by archion — supplied but ignored");
    });

    it("refuses a baseUrl on another host", () => {
      for (const [site, baseUrl] of [
        ["archion", AICHA_VORM_WALD],
        ["matricula", BAIERSBRONN],
        ["archion", "https://www.ancestry.com/search/"],
      ] as const) {
        const r = buildExternalSearchUrl({ site, baseUrl, attributes: {} });
        expect(r.ok, `${site} ${baseUrl}`).toBe(false);
        if (r.ok) return;
        expect(r.reason).toBe("invalid_base_url");
      }
    });

    it("a search site with no attributes is still a no_attributes error", () => {
      const r = buildExternalSearchUrl({ site: "findagrave", attributes: {} });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("no_attributes");
    });
  });

  describe("the tool holds no project state (#4961)", () => {
    it("returns a handoffLine carrying exactly the URL", async () => {
      const r = await buildExternalSearchUrlTool({
        site: "myheritage",
        attributes: { givenName: "Patrick", surname: "Flynn", marriagePlace: "Pennsylvania" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.handoffLine).toBe(`Open this search:\n${r.url}`);
    });

    it("returns summaryStart: the dividing line with the handoffLine under it", async () => {
      const r = await buildExternalSearchUrlTool({
        site: "myheritage",
        attributes: { givenName: "Patrick", surname: "Flynn" },
      });
      expect(r.ok && r.summaryStart).toBe(r.ok && `---\n${r.handoffLine}`);
    });

    it("a browse site's root carries the route to the parish in handoffLine; a parish page does not", () => {
      const root = buildExternalSearchUrl({ site: "matricula", attributes: {} });
      expect(root.ok).toBe(true);
      if (!root.ok) return;
      const lines = root.handoffLine.split("\n");
      expect(lines.slice(0, 2)).toEqual(["Open this search:", root.url]);
      expect(lines[2]).toMatch(/^From there, open the place search \(Suchen → Ortssuche, https:\/\/data\.matricula-online\.eu\/de\/suchen\/\)/);
      expect(root.handoffLine).not.toMatch(/baseUrl/);
      expect(root.notes.join(" ")).not.toMatch(/as baseUrl/);
      const archionRoot = buildExternalSearchUrl({ site: "archion", attributes: {} });
      expect(archionRoot.ok && archionRoot.handoffLine).toMatch(/From there, type the town into the place search/);
      const parish = "https://data.matricula-online.eu/de/deutschland/muenster/ochtrup/";
      const page = buildExternalSearchUrl({ site: "matricula", baseUrl: parish, attributes: {} });
      expect(page.ok && page.handoffLine).toBe(`Open this search:\n${parish}`);
    });

    it("given stale project arguments, refuses nothing and returns no project fields", async () => {
      const stale = { projectPath: "/tmp/old-project", planItemId: "pli_999", standardPlace: "Nowhere" } as object;
      const r = await buildExternalSearchUrlTool({ site: "ancestry", attributes: { surname: "Flynn" }, ...stale });
      expect(r.ok).toBe(true);
      expect(r).not.toHaveProperty("logId");
      expect(r).not.toHaveProperty("captureSteps");
    });

    it("declares no project input of its own", () => {
      const props = buildExternalSearchUrlSchema.inputSchema.properties as Record<string, { description?: string }>;
      expect(props.projectPath).toBeUndefined();
      for (const key of ["planItemId", "standardPlace", "awaitingCapture", "notAwaitedBecause"]) {
        expect(props).not.toHaveProperty(key);
      }
    });
  });

  // Every URL below is the shape verified in a real browser on 2026-11-11
  // (spec §10): this exact Montana URL listed FABBIE S MCELWEE, Serial Patent
  // SER-569015 (24 Feb 1917), and the same URL with geostatecodes=PA returned
  // "No results found" — so the state facet binds inside `searchTerm`.
  describe("blm_glo (#4402)", () => {
    const VERIFIED_MT =
      "https://glorecords.blm.gov/s/advanced-search?searchTerm=%2Fsearch%3Fq%3DMcElwee%2BFabbie" +
      "%26geostatecodes%3DMT%26documenttype%3DPatent%26page%3D1%26pageSize%3D25";

    function innerQuery(url: string): URLSearchParams {
      const term = new URL(url).searchParams.get("searchTerm") ?? "";
      expect(term.startsWith("/search?")).toBe(true);
      return new URLSearchParams(term.slice("/search?".length));
    }

    it("builds the browser-verified URL character for character", () => {
      const r = buildExternalSearchUrl({
        site: "blm_glo",
        attributes: { surname: "McElwee", givenName: "Fabbie", usState: "Montana" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.url).toBe(VERIFIED_MT);
      expect(r.access).toBe("free");
      expect(r.notes.some((n) => n.startsWith("federal land only"))).toBe(true);
      expect(r.notes.filter((n) => n.includes("is not used by blm_glo"))).toEqual([]);
    });

    it.each(["MT", "mt", "Broadwater, Montana, United States"])(
      "usState %s gives the same state facet as \"Montana\"",
      (usState) => {
        const r = buildExternalSearchUrl({
          site: "blm_glo",
          attributes: { surname: "McElwee", givenName: "Fabbie", usState },
        });
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.url).toBe(VERIFIED_MT);
      },
    );

    it("double-encodes a name's own reserved characters so they cannot split the inner query", () => {
      const r = buildExternalSearchUrl({
        site: "blm_glo",
        attributes: { surname: "O'Brien & Co", givenName: "Mary Ann", usState: "Ohio" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const inner = innerQuery(r.url);
      expect(inner.get("q")).toBe("O'Brien & Co Mary Ann");
      expect(inner.get("geostatecodes")).toBe("OH");
      expect(inner.get("documenttype")).toBe("Patent");
      expect([...inner.keys()]).toEqual(["q", "geostatecodes", "documenttype", "page", "pageSize"]);
    });

    it("a surname-only search with no state is nationwide, and says so", () => {
      const r = buildExternalSearchUrl({ site: "blm_glo", attributes: { surname: "McElwee" } });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const inner = innerQuery(r.url);
      expect(inner.get("q")).toBe("McElwee");
      expect(inner.has("geostatecodes")).toBe(false);
      expect(r.notes).toContain("no usState supplied — the search covers every public-land state");
    });

    it("an unrecognized usState searches without a state facet, with a note", () => {
      const r = buildExternalSearchUrl({
        site: "blm_glo",
        attributes: { surname: "McElwee", givenName: "Fabbie", usState: "Atlantis" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(innerQuery(r.url).has("geostatecodes")).toBe(false);
      expect(r.notes).toContain(
        "'usState' names no US state this site can facet on — no state filter was applied",
      );
    });

    it("a state with no name refuses as no_attributes, saying why", () => {
      const r = buildExternalSearchUrl({ site: "blm_glo", attributes: { usState: "Montana" } });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("no_attributes");
      expect(r.errors).toContain("blm_glo needs a surname or given name — a state alone is not a person search");
    });

    // The two edges of the public-land list: Ohio was the first public-land
    // state, Alaska the last.
    it.each(["Ohio", "Alaska", "Wyoming", "Florida"])("public-land state %s builds a URL", (usState) => {
      const r = buildExternalSearchUrl({ site: "blm_glo", attributes: { surname: "McElwee", usState } });
      expect(r.ok).toBe(true);
    });

    it.each([
      "Pennsylvania",
      "Virginia",
      "Georgia",
      "Texas",
      "Kentucky",
      "Tennessee",
      "Vermont",
      "Maine",
      "West Virginia",
      "Hawaii",
      "District of Columbia",
      "Schuylkill, Pennsylvania, United States",
    ])("state-land %s refuses as outside_coverage — no URL whose nil reads as absence", (usState) => {
      const r = buildExternalSearchUrl({ site: "blm_glo", attributes: { surname: "McElwee", usState } });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("outside_coverage");
      expect(r.errors.join(" ")).toMatch(/is not a public-land state/);
    });

    it("refuses a baseUrl on another host", () => {
      const r = buildExternalSearchUrl({
        site: "blm_glo",
        baseUrl: "https://catalog.archives.gov/search",
        attributes: { surname: "McElwee" },
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("invalid_base_url");
    });

    it.each([
      "https://glorecords.blm.gov/search/default.aspx?searchTabIndex=0",
      "https://glorecords.blm.gov/results/default.aspx?searchCriteria=type=patent",
      "https://glorecords.blm.gov/s/",
    ])("refuses a baseUrl on a path that does not take a search: %s", (baseUrl) => {
      const r = buildExternalSearchUrl({ site: "blm_glo", baseUrl, attributes: { surname: "McElwee" } });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("invalid_base_url");
      expect(r.errors.join(" ")).toMatch(/redirect and drop every parameter/);
    });

    it("accepts the portal's own search path as baseUrl, with or without a trailing slash", () => {
      for (const baseUrl of [
        "https://glorecords.blm.gov/s/advanced-search",
        "https://glorecords.blm.gov/s/advanced-search/",
      ]) {
        const r = buildExternalSearchUrl({ site: "blm_glo", baseUrl, attributes: { surname: "McElwee" } });
        expect(r.ok).toBe(true);
      }
    });

    it("names DC with a lower-case 'of' in the refusal", () => {
      const r = buildExternalSearchUrl({
        site: "blm_glo",
        attributes: { surname: "McElwee", usState: "Washington, D.C." },
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.errors[0]).toMatch(/^District of Columbia is not a public-land state/);
    });

    it("the standing note says the search is patents only and how to avoid a name-form false negative", () => {
      const r = buildExternalSearchUrl({ site: "blm_glo", attributes: { surname: "McElwee" } });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const note = r.notes.find((n) => n.startsWith("federal land only")) ?? "";
      expect(note).toMatch(/limited to land patents/);
      expect(note).toMatch(/may not match the full given name/);
      expect(note).not.toMatch(/surname alone|deed records/);
    });

    it("newspapers still scopes region from a state after the shared helper refactor", () => {
      const r = buildExternalSearchUrl({
        site: "newspapers",
        attributes: { surname: "Flynn", searchPlace: "Schuylkill, Pennsylvania, United States" },
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(new URL(r.url).searchParams.get("region")).toBe("us-pa");
    });

    it("is advertised in the schema's site enum", () => {
      expect(buildExternalSearchUrlSchema.inputSchema.properties.site.enum).toContain("blm_glo");
    });
  });

  // Geneteka (spec §10.2). Measured 2026-12-10: the province code `w` is
  // required — no `w`, or a wrong one, returns 0 rows for a search with hits —
  // so a place that names no current province refuses rather than building a
  // URL whose nil reads as evidence of absence.
  describe("geneteka (Polish Genealogical Society index)", () => {
    const BASE = "https://geneteka.genealodzy.pl/index.php?op=gt&lang=eng";
    const ok = (r: ReturnType<typeof buildExternalSearchUrl>) => {
      expect(r.ok).toBe(true);
      if (!r.ok) throw new Error(JSON.stringify(r));
      return r;
    };

    // What FamilySearch's place search said about each Polish place these
    // tests use (dev/probe-geneteka-province.ts, run live 2026-12-21). Most of
    // the test forms are not FamilySearch's spelling, so nothing matches them
    // exactly and the text rule applies.
    const CURRENT = { kind: "current" } as const;
    const NO_MATCH = { kind: "no_match" } as const;
    const LOOKUPS: GenetekaLookups = new Map<string, GenetekaPlaceLookup>([
      ["Ropczyce, Ropczyce-Sędziszów, Podkarpackie, Poland", CURRENT],
      ["Mielec, Mielec, Podkarpackie, Poland", CURRENT],
      ["Lublin, Lublin, Poland", CURRENT],
      ["Wrocław, Wrocław, Lower Silesia, Poland", NO_MATCH],
      ["Bydgoszcz, Bydgoszcz, Kuyavia-Pomerania, Poland", NO_MATCH],
      ["Zielona Góra, Zielona Góra, Lubusz, Poland", NO_MATCH],
      ["Łódź, Łódź, Łódź, Poland", NO_MATCH],
      ["Kraków, Kraków, Lesser Poland Voivodeship, Poland", NO_MATCH],
      ["Płock, Płock, Masovia, Poland", NO_MATCH],
      ["Warszawa, Warszawa, Masovia, Poland", NO_MATCH],
      ["Opole, Opole, Opole, Poland", NO_MATCH],
      ["Rzeszów, Rzeszów, Podkarpackie, Poland", NO_MATCH],
      ["Białystok, Białystok, Podlaskie, Poland", NO_MATCH],
      ["Gdańsk, Gdańsk, Pomerania, Poland", NO_MATCH],
      ["Katowice, Katowice, Silesia, Poland", NO_MATCH],
      ["Kielce, Kielce, Świętokrzyskie, Poland", NO_MATCH],
      ["Olsztyn, Olsztyn, Warmia-Masuria, Poland", NO_MATCH],
      ["Poznań, Poznań, Greater Poland, Poland", NO_MATCH],
      ["Szczecin, Szczecin, West Pomerania, Poland", NO_MATCH],
      ["Kielce, Świętokrzyskie Voivodeship, Poland", NO_MATCH],
      ["Rzeszów, województwo podkarpackie, Polska", NO_MATCH],
      ["Mielec, Subcarpathian Voivodeship, Poland", NO_MATCH],
      ["Przemyśl, Przemyśl, Poland", NO_MATCH],
      // Not Polish, so never looked up. The entry lets only the ends-in-Poland
      // gate make it refuse: without the gate the text rule gives 12sl.
      ["Breslau, Silesia, Germany", NO_MATCH],
      [
        "Toruń, Pomerania, Poland",
        { kind: "historical", currentNames: ["Toruń, Kuyavia-Pomerania, Poland", "Toruń, Kuyavia-Pomerania, Poland"] },
      ],
      ["Siedlce, Siedlce, Lublin, Poland", { kind: "historical", currentNames: ["Siedlce, Masovia, Poland"] }],
      ["Mielec, Mielec County, Kraków, Poland", { kind: "historical", currentNames: ["Mielec, Mielec, Podkarpackie, Poland"] }],
      ["Przecław, Mielec, Rzeszów, Poland", { kind: "historical", currentNames: ["Przecław, Mielec, Podkarpackie, Poland"] }],
      ["Siedlce, Warsaw, Poland", { kind: "historical", currentNames: ["Siedlce, Masovia, Poland", "Siedlce, Masovia, Poland"] }],
    ]);
    const gt = (attributes: BuildExternalSearchUrlAttributes, lookups: GenetekaLookups = LOOKUPS) =>
      buildExternalSearchUrl({ site: "geneteka", attributes }, lookups);

    it("a marriage search takes the spouse as the second person, the province from the place, and ±2 years", () => {
      const r = ok(
        gt({
          givenName: "Jan",
          surname: "Nowak",
          spouseGivenName: "Anna",
          spouseSurname: "Kowalska",
          marriageYear: 1850,
          marriagePlace: "Ropczyce, Ropczyce-Sędziszów, Podkarpackie, Poland",
        }),
      );
      expect(r.url).toBe(
        `${BASE}&bdm=S&w=09pk&rid=S&search_lastname=Nowak&search_name=Jan` +
          "&search_lastname2=Kowalska&search_name2=Anna&from_date=1848&to_date=1852",
      );
      expect(r.access).toBe("free");
      expect(r.notes.some((n) => /1848–1852, 2 years either side of the marriage year/.test(n))).toBe(true);
    });

    it("a birth search uses B, and spouse names are reported unused", () => {
      const r = ok(
        gt({
          surname: "Nowak",
          spouseSurname: "Kowalska",
          birthYear: 1820,
          birthPlace: "Kraków, Kraków, Lesser Poland Voivodeship, Poland",
        }),
      );
      expect(r.url).toBe(`${BASE}&bdm=B&w=06mp&rid=B&search_lastname=Nowak&from_date=1818&to_date=1822`);
      expect(r.notes.some((n) => /'spouseSurname' is not used by geneteka on a birth search/.test(n))).toBe(true);
    });

    it("a death search uses D; a birth with a place and no year has no dates", () => {
      const d = ok(
        gt({ surname: "Nowak", deathYear: 1900, deathPlace: "Lublin, Lublin, Poland" }),
      );
      expect(d.url).toBe(`${BASE}&bdm=D&w=03lb&rid=D&search_lastname=Nowak&from_date=1898&to_date=1902`);
      const b = ok(
        gt({ surname: "Nowak", birthPlace: "Lublin, Lublin, Poland" }),
      );
      expect(b.url).toBe(`${BASE}&bdm=B&w=03lb&rid=B&search_lastname=Nowak`);
    });

    it("Polish names are sent as UTF-8", () => {
      const r = ok(
        gt({ givenName: "Łucja", surname: "Skóra", birthPlace: "Mielec, Mielec, Podkarpackie, Poland" }),
      );
      expect(r.url).toBe(`${BASE}&bdm=B&w=09pk&rid=B&search_lastname=Sk%C3%B3ra&search_name=%C5%81ucja`);
    });

    it.each([
      ["Wrocław, Wrocław, Lower Silesia, Poland", "01ds"],
      ["Bydgoszcz, Bydgoszcz, Kuyavia-Pomerania, Poland", "02kp"],
      ["Lublin, Lublin, Poland", "03lb"],
      ["Zielona Góra, Zielona Góra, Lubusz, Poland", "04ls"],
      ["Łódź, Łódź, Łódź, Poland", "05ld"],
      ["Kraków, Kraków, Lesser Poland Voivodeship, Poland", "06mp"],
      ["Płock, Płock, Masovia, Poland", "07mz"],
      ["Warszawa, Warszawa, Masovia, Poland", "71wa"],
      ["Opole, Opole, Opole, Poland", "08op"],
      ["Rzeszów, Rzeszów, Podkarpackie, Poland", "09pk"],
      ["Białystok, Białystok, Podlaskie, Poland", "10pl"],
      ["Gdańsk, Gdańsk, Pomerania, Poland", "11pm"],
      ["Katowice, Katowice, Silesia, Poland", "12sl"],
      ["Kielce, Kielce, Świętokrzyskie, Poland", "13sk"],
      ["Olsztyn, Olsztyn, Warmia-Masuria, Poland", "14wm"],
      ["Poznań, Poznań, Greater Poland, Poland", "15wp"],
      ["Szczecin, Szczecin, West Pomerania, Poland", "16zp"],
      ["Kielce, Świętokrzyskie Voivodeship, Poland", "13sk"],
      ["Rzeszów, województwo podkarpackie, Polska", "09pk"],
      ["Mielec, Subcarpathian Voivodeship, Poland", "09pk"],
      ["Lviv, Lviv, Ukraine", "21uk"],
      ["Grodno, Grodno, Belarus", "22br"],
      ["Vilnius, Vilnius, Lithuania", "23lt"],
    ] as const)("%s → w=%s", (place, code) => {
      const r = ok(gt({ surname: "Nowak", birthPlace: place }));
      expect(new URL(r.url).searchParams.get("w")).toBe(code);
    });

    // FamilySearch's older Polish forms share the current shape, with a
    // province name that covered other ground then. Geneteka files Toruń's
    // parishes under 02kp and Siedlce's under 07mz (review on #5417). An older
    // form takes the province of the places it means today.
    it.each([
      ["Toruń, Pomerania, Poland", "02kp"],
      ["Siedlce, Siedlce, Lublin, Poland", "07mz"],
      ["Mielec, Mielec County, Kraków, Poland", "09pk"],
      ["Przecław, Mielec, Rzeszów, Poland", "09pk"],
      ["Siedlce, Warsaw, Poland", "07mz"],
    ] as const)("the older form %s → w=%s", (place, code) => {
      const r = ok(gt({ surname: "Nowak", birthPlace: place }));
      expect(new URL(r.url).searchParams.get("w")).toBe(code);
    });

    it("reads the province from the text when the place search says it is a current place", () => {
      const r = ok(gt({ surname: "Nowak", birthPlace: "Toruń, Pomerania, Poland" }, new Map([["Toruń, Pomerania, Poland", CURRENT]])));
      expect(new URL(r.url).searchParams.get("w")).toBe("11pm");
    });

    it("refuses an older form whose places lie in different provinces today, naming them", () => {
      const lookups = new Map<string, GenetekaPlaceLookup>([
        [
          "Toruń, Pomerania, Poland",
          { kind: "historical", currentNames: ["Toruń, Kuyavia-Pomerania, Poland", "Gdańsk, Pomerania, Poland"] },
        ],
      ]);
      const r = gt({ surname: "Nowak", birthPlace: "Toruń, Pomerania, Poland" }, lookups);
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("place_unresolved");
      expect(r.errors[0]).toMatch(/older FamilySearch form/);
      expect(r.errors[0]).toMatch(/"Toruń, Kuyavia-Pomerania, Poland", "Gdańsk, Pomerania, Poland"/);
    });

    it("refuses an older form with no current place", () => {
      const lookups = new Map<string, GenetekaPlaceLookup>([
        ["Toruń, Pomerania, Poland", { kind: "historical", currentNames: [null] }],
      ]);
      const r = gt({ surname: "Nowak", birthPlace: "Toruń, Pomerania, Poland" }, lookups);
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.errors[0]).toMatch(/have no current form/);
    });

    it("refuses when the place lookup failed, saying to try again, never falling back to the text", () => {
      const r = gt(
        { surname: "Nowak", birthPlace: "Lublin, Lublin, Poland" },
        new Map([["Lublin, Lublin, Poland", { kind: "fault" } as const]]),
      );
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("place_unresolved");
      expect(r.errors[0]).toMatch(/could not look "Lublin, Lublin, Poland" up .* try again/);
    });

    it("refuses a Polish place that was not looked up (a direct call with no lookups)", () => {
      const r = buildExternalSearchUrl({ site: "geneteka", attributes: { surname: "Nowak", birthPlace: "Lublin, Lublin, Poland" } });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("place_unresolved");
    });

    // Another event's place may lie in another province: a marriage searched
    // in the birth province finds nothing where the marriage is.
    it.each([
      ["failed", { kind: "fault" } as GenetekaPlaceLookup, /try again/],
      [
        "means places in different provinces",
        { kind: "historical", currentNames: ["Toruń, Kuyavia-Pomerania, Poland", "Gdańsk, Pomerania, Poland"] } as GenetekaPlaceLookup,
        /older FamilySearch form/,
      ],
    ])("refuses when the chosen event's place lookup %s, rather than take another event's place", (_label, lookup, error) => {
      const lookups = new Map<string, GenetekaPlaceLookup>([
        ["Toruń, Pomerania, Poland", lookup],
        ["Lublin, Lublin, Poland", CURRENT],
      ]);
      const r = gt(
        { surname: "Nowak", marriageYear: 1930, marriagePlace: "Toruń, Pomerania, Poland", birthPlace: "Lublin, Lublin, Poland" },
        lookups,
      );
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("place_unresolved");
      expect(r.errors[0]).toMatch(error);
    });

    it("still takes another event's place when the chosen event's place is not Polish", () => {
      const r = ok(
        gt({ surname: "Nowak", marriageYear: 1850, marriagePlace: "Przemyśl, Przemyśl District, Galicia", birthPlace: "Lublin, Lublin, Poland" }),
      );
      expect(new URL(r.url).searchParams.get("w")).toBe("03lb");
    });

    it("gives an older form now in Ukraine, Belarus or Lithuania that country's code", () => {
      const r = ok(
        gt(
          { surname: "Nowak", birthPlace: "Lwów, Lwów, Lwów, Poland" },
          new Map([["Lwów, Lwów, Lwów, Poland", { kind: "historical", currentNames: ["Lviv, Lviv, Ukraine"] } as const]]),
        ),
      );
      expect(new URL(r.url).searchParams.get("w")).toBe("21uk");
    });

    it("refuses an older form whose place today lies outside Poland and its three neighbours", () => {
      const r = gt(
        { surname: "Nowak", birthPlace: "Stolp, Pomerania, Poland" },
        new Map([["Stolp, Pomerania, Poland", { kind: "historical", currentNames: ["Stolp, Pomerania, Germany"] } as const]]),
      );
      expect(r.ok).toBe(false);
    });

    it("refuses when a current place and an older place share the text but lie in different provinces today", () => {
      const r = gt(
        { surname: "Nowak", birthPlace: "Toruń, Pomerania, Poland" },
        new Map([
          [
            "Toruń, Pomerania, Poland",
            { kind: "historical", currentNames: ["Toruń, Pomerania, Poland", "Toruń, Kuyavia-Pomerania, Poland"] } as const,
          ],
        ]),
      );
      expect(r.ok).toBe(false);
    });

    it.each([
      ["a German form with a province name reused today", "Breslau, Silesia, Germany"],
      ["a Prussian form whose province name is reused today", "Breslau, Breslau, Silesia, Prussia, Germany"],
      ["a Prussian Pomerania form", "Stettin, Stettin, Pomerania, Prussia, Germany"],
      ["an Austrian form", "Przemyśl, Przemyśl District, Galicia"],
      ["a 1975-1999 province", "Przemyśl, Przemyśl, Poland"],
      ["a country alone", "Poland"],
      ["a place outside Poland", "Berlin, Berlin, Germany"],
    ])("refuses %s as place_unresolved", (_label, place) => {
      const r = gt({ surname: "Nowak", birthPlace: place });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("place_unresolved");
      expect(r.errors.some((e) => /ending "<province>, Poland"/.test(e))).toBe(true);
    });

    it("refuses a call with no place before checking the surname", () => {
      const r = gt({ givenName: "Jan" });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("place_unresolved");
    });

    it("refuses a call with no surname as no_attributes, saying why", () => {
      const r = gt({ givenName: "Jan", birthPlace: "Lublin, Lublin, Poland" });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.reason).toBe("no_attributes");
      expect(r.errors.some((e) => /geneteka needs a surname/.test(e))).toBe(true);
    });

    it("takes the province from another event's place when the chosen event has none, and says so", () => {
      const r = ok(
        gt({ surname: "Nowak", marriageYear: 1850, birthPlace: "Lublin, Lublin, Poland" }),
      );
      expect(r.url).toBe(`${BASE}&bdm=S&w=03lb&rid=S&search_lastname=Nowak&from_date=1848&to_date=1852`);
      expect(r.notes.some((n) => /province came from 'birthPlace'/.test(n))).toBe(true);
      expect(r.notes.some((n) => /'birthPlace' is not used/.test(n))).toBe(false);
    });

    it("reports a losing event's year as unused (one event per search)", () => {
      const r = ok(
        gt({
          surname: "Nowak",
          marriageYear: 1850,
          marriagePlace: "Lublin, Lublin, Poland",
          birthYear: 1825,
        }),
      );
      expect(new URL(r.url).searchParams.get("bdm")).toBe("S");
      expect(r.notes.some((n) => /'birthYear' is not used by geneteka when marriage attributes are supplied/.test(n))).toBe(
        true,
      );
    });

    it("carries the site's standing caution about province and indexed years", () => {
      const r = ok(
        gt({ surname: "Nowak", birthPlace: "Lublin, Lublin, Poland" }),
      );
      expect(r.notes.some((n) => /one province at a time/.test(n) && /not evidence of absence/.test(n))).toBe(true);
    });

    it("is advertised in the schema's site enum", () => {
      expect(buildExternalSearchUrlSchema.inputSchema.properties.site.enum).toContain("geneteka");
    });
  });
});
