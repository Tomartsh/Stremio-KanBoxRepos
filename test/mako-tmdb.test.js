const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const MakoScraper = require("../classes/MakoScraper");
const helperSource = fs.readFileSync(path.join(__dirname, "../classes/TmdbHelper.js"), "utf8");

function fakeTmdb(impl, enabled = true) {
    const logs = [];
    const requests = [];
    const logger = {};
    for (const level of ["debug", "info", "warn", "error"]) {
        logger[level] = (...args) => logs.push([level, args.join(" ")]);
    }
    const module = { exports: {} };
    const requires = {
        axios: { get: async (url, config) => {
            requests.push({ url, config });
            return impl(url, config);
        } },
        "./constants.js": {
            TMDB: { ENABLED: enabled, BASE_URL: "https://api.themoviedb.org/3",
                API_KEY: "offline-test-only", LANGUAGE: "he" },
            LOG4JS: {}
        },
        log4js: { configure() {}, getLogger: () => logger }
    };
    vm.runInNewContext(helperSource, {
        module,
        require: name => {
            assert.ok(Object.hasOwn(requires, name), "unexpected require " + name);
            return requires[name];
        }
    }, { filename: "TmdbHelper.js" });
    return { helper: new module.exports(), logs, requests };
}

const tmdbEpisode = { id: 7568704, air_date: "2026-10-09", name: "Example" };

test("TMDB documented route and configured credential expose ID and air_date from one request", async () => {
    const { helper, requests } = fakeTmdb(async () => ({ data: tmdbEpisode }));
    assert.equal(await helper.searchTMDBEpisode(329273, 1, 12), 7568704);
    assert.equal(await helper.getEpisodeMetadata(329273, 1, 12), tmdbEpisode);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "https://api.themoviedb.org/3/tv/329273/season/1/episode/12");
    assert.equal(requests[0].config.params.api_key, "offline-test-only");
    assert.equal(requests[0].config.params.language, "he");
});

test("simultaneous episode consumers share the in-flight request", async () => {
    let resolve;
    const pending = new Promise(r => { resolve = r; });
    const { helper, requests } = fakeTmdb(() => pending);
    const p1 = helper.searchTMDBEpisode(329273, 1, 12);
    const p2 = helper.getEpisodeMetadata(329273, 1, 12);
    assert.equal(requests.length, 1);
    resolve({ data: tmdbEpisode });
    assert.equal(await p1, tmdbEpisode.id);
    assert.equal(await p2, tmdbEpisode);
});

test("401 is a distinct TMDB error, not a successful metadata result; no retry or secrets in logs", async () => {
    const { helper, requests, logs } = fakeTmdb(async () => {
        throw Object.assign(new Error("Request failed: https://example/?api_key=SECRET"), {
            response: { status: 401, data: { secret: "SECRET" } }
        });
    });
    assert.equal(await helper.getEpisodeMetadata(329273, 1, 12), null);
    assert.equal(await helper.searchTMDBEpisode(329273, 1, 12), null);
    assert.equal(requests.length, 1);
    assert.match(logs.map(([level, line]) => level + " " + line).join("\n"),
        /warn TMDB episode metadata failed.*HTTP 401/);
    assert.doesNotMatch(JSON.stringify(logs), /SECRET|offline-test-only|api_key=/);
});

test("404 is missing metadata, cached as null and not a block", async () => {
    const { helper, requests, logs } = fakeTmdb(async () => {
        throw Object.assign(new Error("not found"), { response: { status: 404 } });
    });
    assert.equal(await helper.getEpisodeMetadata(329273, 1, 12), null);
    assert.equal(await helper.searchTMDBEpisode(329273, 1, 12), null);
    assert.equal(requests.length, 1);
    assert.ok(logs.some(([level, line]) => level === "debug" && line.includes("TMDB episode metadata not found")));
    assert.ok(!logs.some(([level, line]) => level === "warn" && line.includes("HTTP 404")));
});

test("disabled TMDB or absent series ID makes no request", async () => {
    const disabled = fakeTmdb(async () => { throw new Error("unexpected request"); }, false);
    assert.equal(await disabled.helper.getEpisodeMetadata(329273, 1, 12), null);
    assert.equal(disabled.requests.length, 0);
    const enabled = fakeTmdb(async () => { throw new Error("unexpected request"); });
    assert.equal(await enabled.helper.searchTMDBEpisode(null, 1, 12), null);
    assert.equal(enabled.requests.length, 0);
});

test("Mako getEpisode reuses TMDB dates and IDs with zero duplicate or raw fetches", async t => {
    const { helper, requests } = fakeTmdb(async () => ({ data: tmdbEpisode }));
    const scraper = new MakoScraper();
    scraper.tmdbHelper = helper;
    scraper.fetchMakoJson = async () => ({ media: [] });
    let htmlCalls = 0;
    scraper.fetchMakoHtml = async () => { htmlCalls++; throw new Error("unexpected HTML fallback"); };
    const rawFetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected raw fetch"); });
    const episode = { title: "Episode 12", pics: [{ picUrl: "pic" }], itemVcmId: "test", pageUrl: "/example" };
    const result = await scraper.getEpisode(episode, "il_mako_100", "1", 12, "test", 329273);
    assert.equal(result.status, "1");
    assert.equal(result.tmdbEpisodeId, 7568704);
    assert.equal(result.episodeReleased, "2026-10-09T00:00:00.000Z");
    assert.equal(requests.length, 1);
    assert.equal(htmlCalls, 0);
    assert.equal(rawFetch.mock.callCount(), 0);
});

test("Mako retains extraInfo and HTML date fallback when TMDB has no usable date", async () => {
    const scraper = new MakoScraper();
    scraper.parseExtraInfoDate = value => value === "extra" ? new Date("2026-10-09") : null;
    assert.equal(await scraper.getEpisodeReleaseDate({ extraInfo: "extra" }, "id", "page", { id: 1, air_date: "invalid" }),
        "2026-10-09T00:00:00.000Z");
    scraper.fetchMakoHtml = async () => ({ ok: true, html: "Episode 09.10.2026" });
    assert.equal(await scraper.getEpisodeReleaseDate({}, "id", "page", null), "2026-10-09T00:00:00.000Z");
});
