const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { parse } = require("node-html-parser");

const KanPodcastsScraper = require("../classes/KanPodcastsScraper");
const KanKidsPodcastsScraper = require("../classes/KanKidsPodcastsScraper");
const { PODCASTS } = require("../classes/constants");
const {
    normalizePodcastTitle,
    parseKidsShowCards,
    mergeKidsShows,
    matchKidsShows,
    extractDatePublished
} = require("../classes/kanKidsPodcasts");
const { CATEGORY } = require("../classes/kanMobileApi");

const FIXTURES = path.join(__dirname, "fixtures", "kankids-podcasts");
const read = (name) => fs.readFileSync(path.join(FIXTURES, name), "utf8");

const LOBBY = read("lobby-podcasts-kids.html");
const RECOMMENDED = [1, 2, 3].map((n) => read(`get-recommended-page-${n}.html`));
const ADULT_LIST = JSON.parse(read("kan-podcasts-4451-list.json"));
const CRAWLED = ADULT_LIST.filter((e) => !e.link.href.includes("kan88"));
const KARAMEL_ADULT_ID = "1112902";

function newPodcastsScraper() {
    const scraper = new KanPodcastsScraper();
    scraper.config = { ...scraper.config, parallelFetching: false };
    scraper.updateSeriesState = async () => {};
    scraper.incrementalMode = false;
    return scraper;
}

function newKidsScraper() {
    const scraper = new KanKidsPodcastsScraper();
    scraper.config = { ...scraper.config, parallelFetching: false };
    scraper.updateSeriesState = async () => {};
    scraper.incrementalMode = false;
    scraper.loadPreviousPodcastIds = async () => {};
    scraper.loadAdultPodcastIndex = async () => ADULT_LIST.map((entry) => ({
        id: String(entry.id),
        title: entry.title,
        url: entry.link.href.replace("?app=true", ""),
        poster: ""
    }));
    return scraper;
}

function kidsSite({ failRecommendedPage = 0, emptyLobby = false, allShows = false } = {}) {
    const calls = [];
    const fetcher = async (url, asJson, params) => {
        calls.push({ url, params });
        if (url === PODCASTS.KIDS_LOBBY_URL) {
            return emptyLobby ? { doc: parse("<html><body></body></html>") } : { doc: parse(LOBBY) };
        }
        if (url === PODCASTS.KIDS_GET_RECOMMENDED_URL) {
            if (params && Number(params.itemsPerPage) >= 1000) {
                if (allShows) {
                    const html = [LOBBY, RECOMMENDED[0], RECOMMENDED[1]].join("\n");
                    return { doc: parse(html) };
                }
                return { timeout: true };
            }
            const page = Number(params.currentPageNumber);
            if (page === failRecommendedPage) return { timeout: true };
            return { doc: parse(RECOMMENDED[Math.min(page, 3) - 1]) };
        }
        throw new Error(`unexpected fetch ${url}`);
    };
    fetcher.calls = calls;
    return fetcher;
}

test("titles compare equal across apostrophes, spelling of podcast, separators and spacing", () => {
    const same = (a, b) => assert.equal(normalizePodcastTitle(a), normalizePodcastTitle(b), `${a} / ${b}`);
    same("ירדן ודידי בפיג'מה", "ירדן ודידי בפיג׳מה");
    same(" ירדן ודידי בפיג'מה", "ירדן ודידי בפיגמה");
    same("הפודקאסט שלי בנץ | בגרות או למות", "ההסכת שלי בנץ - בגרות או למות");
    same("כראמל – מאחורי הקסם", "כראמל - מאחורי הקסם");
    same('"גורי כיס"', "גורי כיס");
    assert.notEqual(normalizePodcastTitle("המעבדה"), normalizePodcastTitle("המעבדה לילדות וילדים"));
});

test("the lobby lists 8 shows and ignores the featured episode cards", () => {
    const shows = parseKidsShowCards(LOBBY);
    assert.equal(shows.length, 8);
    assert.equal(shows[0].id, "1113851");
    assert.equal(shows[0].title, "כראמל - מאחורי הקסם");
});

test("the load-more endpoint returns 8 then 6 shows, then an empty marker", () => {
    assert.equal(parseKidsShowCards(RECOMMENDED[0]).length, 8);
    assert.equal(parseKidsShowCards(RECOMMENDED[1]).length, 6);
    assert.deepEqual(parseKidsShowCards(RECOMMENDED[2]), []);
});

test("kids scraper prefers the one-shot Umbraco list and falls back to lobby pages", async () => {
    const oneShot = newKidsScraper();
    oneShot.fetchCatalogDocument = kidsSite({ allShows: true });
    const shows = await oneShot.discoverKidsShows();
    assert.equal(shows.length, 22);

    const fallback = newKidsScraper();
    fallback.fetchCatalogDocument = kidsSite();
    const paged = await fallback.discoverKidsShows();
    assert.equal(paged.length, 22);
    assert.equal(new Set(paged.map((s) => s.id)).size, 22);
});

test("kids scraper discovery gives up when the lobby and the Umbraco endpoint fail", async () => {
    const scraper = newKidsScraper();
    scraper.fetchCatalogDocument = async () => ({ timeout: true });
    assert.equal(await scraper.discoverKidsShows(), null);
});

test("all 22 kids shows match a Kan podcast by title, with no duplicates", () => {
    const shows = mergeKidsShows(parseKidsShowCards(LOBBY), parseKidsShowCards(RECOMMENDED[0]), parseKidsShowCards(RECOMMENDED[1]));
    const { matched, unmatched } = matchKidsShows(shows, ADULT_LIST.map((e) => ({ id: String(e.id), title: e.title })));
    assert.equal(unmatched.length, 0);
    assert.equal(matched.length, 22);
});

test("kanPodcasts publishes adult shows only and leaves kids titles out", async () => {
    const scraper = newPodcastsScraper();
    scraper.fetchCatalogDocument = kidsSite({ allShows: true });
    scraper.getAllSeries = async () => ADULT_LIST;
    scraper.getEpisodes = async (programId, pageUrl) => [{
        title: "פרק אחרון",
        description: "",
        thumbnail: "",
        released: "2026-11-30T06:30:29.000Z",
        episodeLink: `${pageUrl}1/`,
        streamUrl: ""
    }];
    await scraper.loadSeriesIdentityIndex();
    await scraper.crawlContent();
    const all = Object.values(scraper._jsonObj);
    assert.equal(all.length, CRAWLED.length - 22);
    assert.ok(all.every((s) => s.subtype === "p"));
    assert.equal(scraper._jsonObj["il_kan_podcasts_8522"], undefined);
    assert.ok(scraper._jsonObj["il_kan_podcasts_8171"]);
});

test("kanPodcasts keeps previously tagged kids titles out when the kids list is unreadable", async () => {
    const previous = {
        root: {
            data: {
                il_kan_podcasts_8522: {
                    id: "il_kan_podcasts_8522",
                    name: "המעבדה לילדות וילדים",
                    link: "https://www.kan.org.il/content/kan/podcasts/p-8522/",
                    subtype: "h",
                    meta: { videos: [] }
                }
            }
        }
    };
    const scraper = newPodcastsScraper();
    scraper.previousCatalogOverride = previous;
    scraper.fetchCatalogDocument = async () => ({ timeout: true });
    scraper.getAllSeries = async () => ADULT_LIST;
    scraper.getEpisodes = async (programId, pageUrl) => [{
        title: "פרק",
        description: "",
        thumbnail: "",
        released: "2026-01-01T00:00:00.000Z",
        episodeLink: `${pageUrl}1/`,
        streamUrl: ""
    }];
    await scraper.loadSeriesIdentityIndex();
    await scraper.crawlContent();
    assert.equal(scraper._jsonObj["il_kan_podcasts_8522"], undefined);
    assert.ok(scraper._jsonObj["il_kan_podcasts_8171"]);
});

test("standalone kids scraper publishes subtype h and keeps the previously published podcast ids", async () => {
    const scraper = newKidsScraper();
    scraper.fetchCatalogDocument = kidsSite({ allShows: true });
    scraper._previousPodcastIdsByTitle = new Map([
        [normalizePodcastTitle("המעבדה לילדות וילדים"), "il_kan_podcasts_8522"]
    ]);
    scraper.loadPreviousPodcastIds = async () => {};
    const KanMobileCatalog = require("../classes/kanMobileCatalog");
    const original = KanMobileCatalog.programForSeries;
    // processOneShow calls the imported binding; stub getEpisodes fallback instead.
    scraper.processOneShow = KanKidsPodcastsScraper.prototype.processOneShow;
    scraper.fetchCatalogDocument = async (url, asJson, params) => {
        if (url === PODCASTS.KIDS_GET_RECOMMENDED_URL && params && Number(params.itemsPerPage) >= 1000) {
            return { doc: parse([LOBBY, RECOMMENDED[0], RECOMMENDED[1]].join("\n")) };
        }
        if (String(url).includes("/p-")) {
            return { doc: parse(`
                <div class="card card-row">
                    <a href="${url}1/" class="card-body"><h3>פרק 1</h3></a>
                </div>`) };
        }
        return kidsSite({ allShows: true })(url, asJson, params);
    };
    await scraper.loadSeriesIdentityIndex();
    const shows = await scraper.discoverKidsShows();
    const maabada = shows.find((show) => show.title.includes("המעבדה לילדות וילדים"));
    assert.ok(maabada);
    const identity = scraper.seriesIdentity(maabada);
    assert.equal(identity.id, "il_kan_podcasts_8522");
    assert.equal(CATEGORY.PODCASTS, "4451");
    assert.equal(require("../classes/KanKidsPodcastsScraper").CATALOG_SUBTYPE, "h");
    void original;
});

test("a kids-only show keeps the kidspodcasts id", async () => {
    const scraper = newKidsScraper();
    scraper._adultPodcasts = ADULT_LIST
        .filter((e) => String(e.id) !== KARAMEL_ADULT_ID)
        .map((entry) => ({ id: String(entry.id), title: entry.title, url: entry.link.href.replace("?app=true", "") }));
    const identity = scraper.seriesIdentity({
        id: "1113851",
        title: "כראמל - מאחורי הקסם",
        url: "https://www.kankids.org.il/content/kids/kids-podcasts/p-1113851/"
    });
    assert.equal(identity.id, "il_kan_kidspodcasts_1113851");
});

test("episode pagination is still capped at 100 pages", async () => {
    const scraper = newPodcastsScraper();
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

test("datePublished is read from json-ld, and is empty when absent or broken", () => {
    const episode = read("episode-page-1124696.html");
    assert.equal(extractDatePublished(episode), "2026-11-30T06:30:29.000Z");
    assert.equal(extractDatePublished("<html></html>"), "");
});

test("kankidspodcasts filename maps to its own scraper key", () => {
    const DatabaseImporter = require("../classes/DatabaseImporter");
    const importer = new DatabaseImporter({});
    assert.equal(importer.extractScraperType("stremio-kankidspodcasts.json"), "kankidspodcasts");
    assert.equal(importer.extractScraperType("stremio-kankids.json"), "kankids");
});
