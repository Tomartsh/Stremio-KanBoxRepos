const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { parse } = require("node-html-parser");

const KanPodcastsScraper = require("../classes/KanPodcastsScraper");
const { PODCASTS } = require("../classes/constants");
const {
    normalizePodcastTitle,
    parseKidsShowCards,
    mergeKidsShows,
    matchKidsShows,
    subtypeForAdultSeries,
    extractDatePublished
} = require("../classes/kanKidsPodcasts");

const FIXTURES = path.join(__dirname, "fixtures", "kankids-podcasts");
const read = (name) => fs.readFileSync(path.join(FIXTURES, name), "utf8");

// Captured from the real kids podcasts lobby, its load-more endpoint
// (pages 1 and 2 hold shows, page 3 is the empty end marker), and the Kan
// podcasts list (mobile API category 4451, both pages).
const LOBBY = read("lobby-podcasts-kids.html");
const RECOMMENDED = [1, 2, 3].map((n) => read(`get-recommended-page-${n}.html`));
const ADULT_LIST = JSON.parse(read("kan-podcasts-4451-list.json"));


// The Kan list id equals the p-ID of the page for every show that has one.
const ADULT_URL_ID = (entry) => entry.id;
const adultUrlIds = ADULT_LIST.map(ADULT_URL_ID);

// Kids show 1113851 is the Kan podcast p-1112902 (the ids differ).
const KARAMEL_ADULT_ID = "1112902";
// The crawl leaves out the Kan 88 podcasts page, which has its own scraper.
const CRAWLED = ADULT_LIST.filter((e) => !e.link.href.includes("kan88"));

const stremioIdOf = (entry) => newScraper().seriesIdFor(entry.link.href.replace("?app=true", ""), PODCASTS.SUBPREFIX, entry.title);

// ---- helpers -------------------------------------------------------------

function newScraper() {
    const scraper = new KanPodcastsScraper();
    scraper.config = { ...scraper.config, parallelFetching: false };
    scraper.updateSeriesState = async () => {};
    scraper.incrementalMode = false;
    return scraper;
}

/** fetchCatalogDocument that serves the captured kids pages. */
function kidsSite({ failRecommendedPage = 0, emptyLobby = false } = {}) {
    const calls = [];
    const fetcher = async (url, asJson, params) => {
        calls.push({ url, params });
        if (url === PODCASTS.KIDS_LOBBY_URL) {
            return emptyLobby ? { doc: parse("<html><body></body></html>") } : { doc: parse(LOBBY) };
        }
        if (url === PODCASTS.KIDS_GET_RECOMMENDED_URL) {
            const page = Number(params.currentPageNumber);
            if (page === failRecommendedPage) return { timeout: true };
            return { doc: parse(RECOMMENDED[Math.min(page, 3) - 1]) };
        }
        throw new Error(`unexpected fetch ${url}`);
    };
    fetcher.calls = calls;
    return fetcher;
}

async function discoverAll() {
    const scraper = newScraper();
    scraper.fetchCatalogDocument = kidsSite();
    return scraper.discoverKidsShows();
}

function matchAll(shows, adult = ADULT_LIST) {
    return matchKidsShows(shows, adult.map((e) => ({ id: ADULT_URL_ID(e), title: e.title })));
}

// ---- title normalization -------------------------------------------------

test("titles compare equal across apostrophes, spelling of podcast, separators and spacing", () => {
    const same = (a, b) => assert.equal(normalizePodcastTitle(a), normalizePodcastTitle(b), `${a} / ${b}`);
    same("ירדן ודידי בפיג'מה", "ירדן ודידי בפיג׳מה");
    same(" ירדן ודידי בפיג'מה", "ירדן ודידי בפיגמה");
    same("הפודקאסט שלי בנץ | בגרות או למות", "ההסכת שלי בנץ - בגרות או למות");
    same("הפודקאסט שלי בנץ  |  בגרות או למות", "ההסכת שלי בנץ - בגרות או למות");
    same("כראמל – מאחורי הקסם", "כראמל - מאחורי הקסם");
    same('"גורי כיס"', "גורי כיס");
    same("Space   Agent", "space agent");
    assert.equal(normalizePodcastTitle(""), "");
    assert.equal(normalizePodcastTitle(null), "");
});

test("titles that only share words stay different", () => {
    assert.notEqual(normalizePodcastTitle("המעבדה"), normalizePodcastTitle("המעבדה לילדות וילדים"));
    assert.notEqual(normalizePodcastTitle("היסטוריה לילדים"), normalizePodcastTitle("היסטוריה"));
    assert.notEqual(normalizePodcastTitle("הסכת"), normalizePodcastTitle("הסכתים"));
});

// ---- parsing the lobby and the load-more endpoint ------------------------

test("the lobby lists 8 shows and ignores the featured episode cards", () => {
    const shows = parseKidsShowCards(LOBBY);
    assert.equal(shows.length, 8);
    for (const show of shows) {
        assert.match(show.id, /^\d+$/);
        assert.ok(show.title, `title of ${show.id}`);
        assert.equal(show.href, `/content/kids/kids-podcasts/p-${show.id}/`);
        assert.equal(show.url, `https://www.kankids.org.il/content/kids/kids-podcasts/p-${show.id}/`);
    }
    const first = shows[0];
    assert.equal(first.id, "1113851");
    assert.equal(first.title, "כראמל - מאחורי הקסם");
    assert.equal(first.poster, "https://www.kankids.org.il/media/022oirrp/500x500_cramel.jpg");
    assert.match(first.description, /רועי שגב/);
    // The cards decode &#x27; and trim the stray leading space.
    assert.ok(mergeKidsShows(shows, parseKidsShowCards(RECOMMENDED[0])).some((s) => s.title === "ירדן ודידי בפיג'מה"));
});

test("the load-more endpoint returns 8 then 6 shows, then an empty marker", () => {
    assert.equal(parseKidsShowCards(RECOMMENDED[0]).length, 8);
    assert.equal(parseKidsShowCards(RECOMMENDED[1]).length, 6);
    assert.deepEqual(parseKidsShowCards(RECOMMENDED[2]), []);
});

test("parsing accepts a parsed document, nothing, or a page without shows", () => {
    assert.equal(parseKidsShowCards(parse(LOBBY)).length, 8);
    assert.deepEqual(parseKidsShowCards(null), []);
    assert.deepEqual(parseKidsShowCards("<div>no shows</div>"), []);
});

// ---- discovery -----------------------------------------------------------

test("discovery finds all 22 kids shows once each and stops at the empty page", async () => {
    const scraper = newScraper();
    scraper.fetchCatalogDocument = kidsSite();
    const shows = await scraper.discoverKidsShows();
    assert.equal(shows.length, 22);
    assert.equal(new Set(shows.map((s) => s.id)).size, 22);
    assert.equal(new Set(shows.map((s) => normalizePodcastTitle(s.title))).size, 22);

    const calls = scraper.fetchCatalogDocument.calls;
    assert.equal(calls.length, 4); // lobby + pages 1, 2 (shows) + page 3 (empty)
    assert.equal(calls[0].url, PODCASTS.KIDS_LOBBY_URL);
    const pages = calls.slice(1).map((c) => c.params);
    assert.deepEqual(pages.map((p) => p.currentPageNumber), [1, 2, 3]);
    for (const p of pages) {
        assert.equal(p.nodeId, "419086");
        assert.equal(p.itemsPerPage, 8);
        assert.equal(p.componentItemsToSkip, 0);
        assert.equal(p.componentItemsToTake, 2147483647);
    }
});

test("discovery gives up (null) when the lobby, a page, or the layout fails", async () => {
    const lobbyDown = newScraper();
    lobbyDown.fetchCatalogDocument = async () => ({ timeout: true });
    assert.equal(await lobbyDown.discoverKidsShows(), null);

    const pageDown = newScraper();
    pageDown.fetchCatalogDocument = kidsSite({ failRecommendedPage: 2 });
    assert.equal(await pageDown.discoverKidsShows(), null);

    const noShows = newScraper();
    noShows.fetchCatalogDocument = kidsSite({ emptyLobby: true });
    assert.equal(await noShows.discoverKidsShows(), null);

    const throws = newScraper();
    throws.fetchCatalogDocument = async () => { throw new Error("boom"); };
    assert.equal(await throws.discoverKidsShows(), null);
});

test("discovery stops at the page limit when the endpoint never runs dry", async () => {
    const scraper = newScraper();
    let page = 0;
    scraper.fetchCatalogDocument = async (url, asJson, params) => {
        if (url === PODCASTS.KIDS_LOBBY_URL) return { doc: parse(LOBBY) };
        page = Number(params.currentPageNumber);
        const id = 9000000 + page;
        return {
            doc: parse(`<div class="card-list-item"><a href="/content/kids/kids-podcasts/p-${id}/"><h3>Show ${page}</h3></a></div>`)
        };
    };
    const shows = await scraper.discoverKidsShows();
    assert.equal(page, PODCASTS.KIDS_MAX_RECOMMENDED_PAGES);
    assert.equal(shows.length, 8 + PODCASTS.KIDS_MAX_RECOMMENDED_PAGES);
});

// ---- matching against the Kan podcasts ----------------------------------

test("all 22 kids shows match a Kan podcast by title, with no duplicates", async () => {
    const shows = await discoverAll();
    const { matched, unmatched, kidsTitles } = matchAll(shows);
    assert.equal(unmatched.length, 0, `unmatched: ${unmatched.map((s) => s.title).join(", ")}`);
    assert.equal(matched.length, 22);
    assert.equal(kidsTitles.size, 22);
    for (const { show, adultIds } of matched) {
        assert.equal(adultIds.length, 1, `${show.title} matches ${adultIds.join(",")}`);
        assert.ok(adultUrlIds.includes(adultIds[0]));
    }
    const adultIds = matched.map((m) => m.adultIds[0]);
    assert.equal(new Set(adultIds).size, 22, "no Kan podcast is claimed by two kids shows");
});

test("the hard cases match: apostrophe styles, הפודקאסט/ההסכת, and the look-alike המעבדה", async () => {
    const shows = await discoverAll();
    const { matched } = matchAll(shows);
    const adultFor = (kidsId) => matched.find((m) => m.show.id === kidsId).adultIds[0];
    assert.equal(adultFor("895705"), "895110"); // הפודקאסט שלי בנץ | ... / ההסכת שלי בנץ - ...
    assert.equal(adultFor("708949"), "708801"); // פיג'מה with ' vs ׳
    const claimed = matched.map((m) => m.adultIds[0]);
    assert.ok(!claimed.includes("8171"), "המעבדה must not match a kids show");
    assert.ok(adultUrlIds.includes("8171") && adultUrlIds.includes("8522"));
});

test("a kids show with no Kan podcast is reported as unmatched", async () => {
    const shows = await discoverAll();
    const adult = ADULT_LIST.filter((e) => ADULT_URL_ID(e) !== KARAMEL_ADULT_ID);
    const { matched, unmatched } = matchAll(shows, adult);
    assert.equal(matched.length, 21);
    assert.deepEqual(unmatched.map((s) => s.id), ["1113851"]);
});

test("a duplicate Kan listing of a kids show is tagged too", () => {
    const { matched } = matchKidsShows(
        [{ id: "1", title: "תכנית" }],
        [{ id: "10", title: "תכנית" }, { id: "11", title: "תכנית " }, { id: "12", title: "אחרת" }]
    );
    assert.deepEqual(matched[0].adultIds, ["10", "11"]);
});

test("subtype: kids shows are h, others p, and published h survives an unreadable lobby", () => {
    const titles = new Set([normalizePodcastTitle("סוכן חלל")]);
    assert.equal(subtypeForAdultSeries("סוכן חלל", titles, "p"), "h");
    assert.equal(subtypeForAdultSeries("עוד תכנית", titles, "h"), "p");
    assert.equal(subtypeForAdultSeries("סוכן חלל", null, "p"), "p");
    assert.equal(subtypeForAdultSeries("סוכן חלל", null, "h"), "h");
    assert.equal(subtypeForAdultSeries("סוכן חלל", null, null), "p");
});

// ---- the whole crawl -----------------------------------------------------

/** Scraper with the Kan list and episodes stubbed, kids pages from fixtures. */
function crawlScraper({ adult = ADULT_LIST, kids = kidsSite(), incremental = false, previous = null } = {}) {
    const scraper = newScraper();
    scraper.incrementalMode = incremental;
    scraper.fetchCatalogDocument = kids;
    scraper.getAllSeries = async () => adult;
    scraper.episodeCalls = [];
    scraper.getEpisodes = async (programId, pageUrl) => {
        scraper.episodeCalls.push(pageUrl);
        return [{
            title: "פרק אחרון",
            description: "",
            thumbnail: "",
            released: "2026-11-30T06:30:29.000Z",
            episodeLink: `${pageUrl}1/`,
            streamUrl: ""
        }];
    };
    if (previous) scraper.previousCatalogOverride = previous;
    return scraper;
}

test("crawl publishes the 22 kids shows as h (once each) and every other Kan podcast as p", async () => {
    const scraper = crawlScraper();
    await scraper.loadSeriesIdentityIndex();
    await scraper.crawlContent();

    const all = Object.values(scraper._jsonObj);
    const kids = all.filter((s) => s.subtype === "h");
    const adult = all.filter((s) => s.subtype === "p");
    assert.equal(kids.length, 22);
    assert.equal(kids.length + adult.length, all.length);
    assert.equal(all.length, CRAWLED.length, "no show is published twice");
    assert.equal(new Set(all.map((s) => s.id)).size, all.length);
    assert.equal(new Set(all.map((s) => s.link)).size, all.length);

    // Ids and links stay those of the Kan podcasts, so nothing is renamed.
    assert.ok(scraper._jsonObj["il_kan_podcasts_895110"], "בנץ keeps its Kan id");
    assert.equal(scraper._jsonObj["il_kan_podcasts_895110"].subtype, "h");
    assert.equal(scraper._jsonObj["il_kan_podcasts_708801"].subtype, "h");
    assert.equal(scraper._jsonObj["il_kan_podcasts_8171"].subtype, "p");
    assert.equal(scraper._jsonObj["il_kan_podcasts_8522"].subtype, "h", "המעבדה לילדות וילדים is a kids show");
    assert.ok(!all.some((s) => s.id.includes("kidspodcasts")), "no kids-only series when all match");
    for (const series of kids) assert.equal(series.type, "Podcasts");
});

test("crawl keeps working on the Kan list when the kids lobby is unreadable", async () => {
    const down = async (url, asJson, params) => {
        if (url.includes("kankids.org.il")) return { timeout: true };
        throw new Error("unexpected " + url);
    };
    const scraper = crawlScraper({ kids: down });
    await scraper.loadSeriesIdentityIndex();
    await scraper.crawlContent();
    const all = Object.values(scraper._jsonObj);
    assert.equal(all.length, CRAWLED.length);
    assert.ok(all.every((s) => s.subtype === "p"), "nothing known about kids, nothing tagged");
});

test("a series published as h stays h when the lobby is unreadable", async () => {
    const previous = {
        root: {
            data: {
                il_kan_podcasts_895110: {
                    id: "il_kan_podcasts_895110",
                    name: "ההסכת שלי בנץ - בגרות או למות",
                    link: "https://www.kan.org.il/content/kan/podcasts/p-895110/",
                    subtype: "h",
                    meta: { videos: [] }
                }
            }
        }
    };
    const scraper = crawlScraper({ kids: async () => ({ timeout: true }), previous });
    await scraper.loadSeriesIdentityIndex();
    await scraper.crawlContent();
    assert.equal(scraper._jsonObj["il_kan_podcasts_895110"].subtype, "h");
    assert.equal(scraper._jsonObj["il_kan_podcasts_8171"].subtype, "p");
});

test("a series moved to the kids list is scraped again even if its episodes are unchanged", async () => {
    // Published run: everything "p". Kids lobby now lists 22 shows.
    const data = {};
    for (const entry of ADULT_LIST) {
        const id = stremioIdOf(entry);
        data[id] = {
            id, name: entry.title, link: entry.link.href.replace("?app=true", ""),
            subtype: "p", meta: { videos: [] }
        };
    }
    const scraper = crawlScraper({ incremental: true, previous: { root: { data } } });
    const quickChecked = [];
    scraper.shouldScrapeSeriesQuickCheck = async (id) => {
        quickChecked.push(id);
        return false; // nothing changed upstream
    };
    await scraper.loadSeriesIdentityIndex();
    await scraper.crawlContent();

    assert.equal(Object.keys(scraper._jsonObj).length, 22, "only the 22 moved shows are re-published");
    assert.ok(Object.values(scraper._jsonObj).every((s) => s.subtype === "h"));
    assert.equal(quickChecked.length, CRAWLED.length - 22, "unchanged p series still use the quick check");
    assert.ok(!quickChecked.includes("il_kan_podcasts_895110"));
});

test("once published as h, an unchanged kids show is skipped by the quick check", async () => {
    const data = {};
    for (const entry of ADULT_LIST) {
        const id = stremioIdOf(entry);
        data[id] = { id, name: entry.title, link: entry.link.href.replace("?app=true", ""), subtype: "p", meta: { videos: [] } };
    }
    const first = crawlScraper({ incremental: true, previous: { root: { data } } });
    first.shouldScrapeSeriesQuickCheck = async () => false;
    await first.loadSeriesIdentityIndex();
    await first.crawlContent();
    for (const series of Object.values(first._jsonObj)) data[series.id] = series; // publish

    const second = crawlScraper({ incremental: true, previous: { root: { data } } });
    second.shouldScrapeSeriesQuickCheck = async () => false;
    await second.loadSeriesIdentityIndex();
    await second.crawlContent();
    assert.equal(Object.keys(second._jsonObj).length, 0);
});

test("a show leaving the kids lobby goes back to p", async () => {
    const data = {
        il_kan_podcasts_8171: {
            id: "il_kan_podcasts_8171", name: "המעבדה",
            link: "https://www.kan.org.il/content/kan/podcasts/p-8171/", subtype: "h", meta: { videos: [] }
        }
    };
    const scraper = crawlScraper({ incremental: true, previous: { root: { data } } });
    scraper.shouldScrapeSeriesQuickCheck = async () => false;
    await scraper.loadSeriesIdentityIndex();
    await scraper.crawlContent();
    assert.equal(scraper._jsonObj["il_kan_podcasts_8171"].subtype, "p");
});

// ---- a kids show with no Kan podcast -------------------------------------

const KIDS_SHOW_PAGE = read("show-page-p-1113851.html");
const KIDS_EPISODE_PAGE = read("episode-page-1124696.html");

function kidsOnlyScraper() {
    const kids = kidsSite();
    const scraper = newScraper();
    const served = [];
    scraper.fetchCatalogDocument = async (url, asJson, params) => {
        served.push(url);
        if (url === `${PODCASTS.KIDS_BASE_URL}/content/kids/kids-podcasts/p-1113851/`) return { doc: parse(KIDS_SHOW_PAGE) };
        if (/\/p-1113851\/1124696\/$/.test(url)) return { doc: parse(KIDS_EPISODE_PAGE) };
        if (/\/p-1113851\/\d+\/$/.test(url)) return { doc: parse("<html><body>no date here</body></html>") };
        return kids(url, asJson, params);
    };
    scraper.getAllSeries = async () => ADULT_LIST.filter((e) => ADULT_URL_ID(e) !== KARAMEL_ADULT_ID);
    // Kan podcast pages are stubbed; the kids show page goes through the real getEpisodes.
    const realGetEpisodes = scraper.getEpisodes.bind(scraper);
    scraper.getEpisodes = async (programId, pageUrl) => {
        if (pageUrl.startsWith(PODCASTS.KIDS_BASE_URL)) return realGetEpisodes(programId, pageUrl);
        return [{ title: "פרק", description: "", thumbnail: "", released: "2026-01-01T00:00:00.000Z", episodeLink: `${pageUrl}1/`, streamUrl: "" }];
    };
    scraper.served = served;
    return scraper;
}

test("a kids show with no Kan podcast is scraped from kankids.org.il as h", async () => {
    const scraper = kidsOnlyScraper();
    await scraper.loadSeriesIdentityIndex();
    await scraper.crawlContent();

    const series = scraper._jsonObj["il_kan_kidspodcasts_1113851"];
    assert.ok(series, "kids-only series published");
    assert.equal(series.subtype, "h");
    assert.equal(series.type, "Podcasts");
    assert.equal(series.name, "כראמל - מאחורי הקסם");
    assert.equal(series.link, "https://www.kankids.org.il/content/kids/kids-podcasts/p-1113851/");
    assert.equal(series.meta.poster, "https://www.kankids.org.il/media/022oirrp/500x500_cramel.jpg");

    const videos = series.meta.videos;
    assert.equal(videos.length, 5);
    for (const video of videos) {
        assert.match(video.episodeLink, /^https:\/\/www\.kankids\.org\.il\/content\/kids\/kids-podcasts\/p-1113851\/\d+\/$/);
        assert.match(video.thumbnail, /^https:\/\/www\.kankids\.org\.il\/media\//);
        assert.deepEqual(video.streams, []);
    }
    // Episode numbers run from the newest down, ids follow the series id.
    assert.equal(videos[0].id, "il_kan_kidspodcasts_1113851:1:5");
    assert.equal(videos[4].id, "il_kan_kidspodcasts_1113851:1:1");
    assert.match(videos[0].title, /^פרק 5: /);

    // The 21 other kids shows are Kan podcasts tagged h, not scraped twice.
    const kids = Object.values(scraper._jsonObj).filter((s) => s.subtype === "h");
    assert.equal(kids.length, 22);
});

test("kids episode dates come from the episode json-ld datePublished", async () => {
    const scraper = kidsOnlyScraper();
    await scraper.loadSeriesIdentityIndex();
    await scraper.crawlContent();
    const videos = scraper._jsonObj["il_kan_kidspodcasts_1113851"].meta.videos;
    const dated = videos.filter((v) => v.released);
    assert.equal(dated.length, 1, "only the episode whose page has a date");
    assert.equal(dated[0].released, "2026-11-30T06:30:29.000Z");
    assert.equal(videos[0].released, "2026-11-30T06:30:29.000Z", "dated episode sorts first");
    assert.ok(scraper.served.some((u) => u.endsWith("/p-1113851/1124696/")));
});

test("a kids-only show is not scraped when the Kan list could not be read in full", async () => {
    const scraper = kidsOnlyScraper();
    scraper.getAllSeries = async () => {
        scraper.noteListingIncomplete("mobile api");
        return ADULT_LIST.filter((e) => ADULT_URL_ID(e) !== KARAMEL_ADULT_ID);
    };
    await scraper.loadSeriesIdentityIndex();
    await scraper.crawlContent();
    assert.ok(!scraper._jsonObj["il_kan_kidspodcasts_1113851"]);
});

test("a kids-only show is not scraped when the Kan list is empty", async () => {
    const scraper = kidsOnlyScraper();
    scraper.getAllSeries = async () => [];
    await scraper.loadSeriesIdentityIndex();
    await scraper.crawlContent();
    assert.deepEqual(Object.keys(scraper._jsonObj), []);
});

test("episode links and images are made absolute against the page's own site", async () => {
    const scraper = newScraper();
    const elem = (base) => parse(`
        <div class="card card-row">
            <a href="/media-x" class="card-img"><img src="/media/a/b.jpg?w=1" class="img-full"></a>
            <a href="/content/x/p-1/2/" class="card-body"><h3>פרק 1: שם</h3><div class="description">תיאור</div></a>
        </div>`).querySelector("div.card.card-row");
    const adult = await scraper.parseEpisodeElement(elem(), "1");
    assert.equal(adult.episodeLink, "https://www.kan.org.il/content/x/p-1/2/");
    assert.equal(adult.thumbnail, "https://www.kan.org.il/media/a/b.jpg");
    const kids = await scraper.parseEpisodeElement(elem(), "1", "https://www.kankids.org.il");
    assert.equal(kids.episodeLink, "https://www.kankids.org.il/content/x/p-1/2/");
    assert.equal(kids.thumbnail, "https://www.kankids.org.il/media/a/b.jpg");
    assert.equal(kids.released, "");
});

test("datePublished is read from json-ld, and is empty when absent or broken", () => {
    assert.equal(extractDatePublished(KIDS_EPISODE_PAGE), "2026-11-30T06:30:29.000Z");
    assert.equal(extractDatePublished("<html></html>"), "");
    assert.equal(extractDatePublished(null), "");
    assert.equal(extractDatePublished('<script type="application/ld+json">{nope</script>'), "");
    assert.equal(
        extractDatePublished('<script type="application/ld+json">{"datePublished": "2026-01-02T03:04:05+02:00",}</script>'),
        "2026-01-02T01:04:05.000Z"
    );
    assert.equal(
        extractDatePublished('<script type="application/ld+json">[{"@type":"x"},{"mainEntity":{"datePublished":"2025-05-05"}}]</script>'),
        "2025-05-05T00:00:00.000Z"
    );
    assert.equal(extractDatePublished('<script type="application/ld+json">{"datePublished":"not a date"}</script>'), "");
});

// ---- the page cap is unchanged ------------------------------------------

test("episode pagination is still capped at 100 pages", async () => {
    const scraper = newScraper();
    const fetched = [];
    scraper.fetchCatalogDocument = async (url) => {
        fetched.push(url);
        const page = Number(/page=(\d+)/.exec(url)?.[1] || 1);
        return {
            doc: parse(`
                <ul><li class="pagination-page__item" title="Last page" data-num="500"></li></ul>
                <div class="card card-row">
                    <a href="/content/kan/podcasts/p-1/${page}/" class="card-body"><h3>פרק ${page}</h3></a>
                </div>`)
        };
    };
    const episodes = await scraper.getEpisodes("1", "https://www.kan.org.il/content/kan/podcasts/p-1/");
    assert.equal(fetched.length, 100);
    assert.equal(episodes.length, 100);
});
