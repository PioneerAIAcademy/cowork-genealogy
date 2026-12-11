import { describe, it, expect, vi } from "vitest";

// The survey's live volume search leaves out a film's other items: it would
// pay for the film lookups and show none of them.
const mockVolumeSearch = vi.hoisted(() => vi.fn());
vi.mock("../../src/tools/volume-search.js", () => ({ volumeSearch: mockVolumeSearch }));

import { liveSurveyDeps } from "../../src/tools/locality-survey.js";
import { LOCAL } from "../../src/auth/principal.js";

describe("locality_survey's live volume search", () => {
  it("turns off a film's other items and passes the arguments through", async () => {
    mockVolumeSearch.mockResolvedValue({ query: { standardPlace: "x", pageSize: 10 }, totalResults: 0, results: [] });
    const args = { standardPlace: "Bojnice, Prievidza, Slovakia", summary: true as const };

    await liveSurveyDeps(LOCAL).volumes(args);

    expect(mockVolumeSearch).toHaveBeenCalledWith(args, { otherItems: false }, LOCAL);
  });
});
