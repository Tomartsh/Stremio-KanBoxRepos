const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const AdmZip = require("adm-zip");
const KanDigitalScraper = require("../classes/KanDigitalScraper");
const { countCatalog, decidePublish } = require("../classes/catalogGate");
const { mergeSeededVideos } = require("../classes/kanDigitalParse");

function seriesRow(id, videoCount) {
    return {
        id,
        name: id,
        link: `https://www.kan.org.il/content/kan/kan-11/${id.replace(/^il_kan_digital_/, "p-")}/`,
        meta: {
            id,
            name: id,
            videos: Array.from({ length: videoCount }, (_, index) => ({
                id: `${id}:${index}`,
                name: `פרק ${index + 1}`,
                season: 1,
                episode: index + 1,
                episodeLink: `https://www.kan.org.il/content/kan/kan-11/p-1/${index}/`,
                released: "2020-01-01T00:00:00.000Z"
            }))
        }
    };
}

test("a kanDigital run starts from the previous catalog and keeps series it does not reach", async () => {
    const data = {};
    for (let index = 0; index < 10; index++) {
        data[`kept-${index}`] = seriesRow(`kept-${index}`, 10);
    }
    const scraper = new KanDigitalScraper();
    scraper.previousCatalogOverride = { data };
    const seeded = await scraper.seedPreviousCatalog();
    assert.equal(seeded, 10);
    assert.equal(Object.keys(scraper.getJsonObject()).length, 10);
    assert.equal(scraper.alreadyHandled("kept-0"), false);

    scraper.addToJsonObject(
        "kept-0",
        "updated",
        data["kept-0"].link,
        "",
        "",
        [],
        data["kept-0"].meta.videos,
        "d",
        "series"
    );
    const catalog = scraper.getJsonObject();
    assert.equal(catalog["kept-0"].name, "updated");
    assert.equal(catalog["kept-9"].meta.videos.length, 10);

    const counts = countCatalog(catalog);
    const decision = decidePublish({
        scraperName: "KanDigital",
        exportFilename: "stremio-kandigital",
        counts,
        previous: countCatalog({ data }),
        catalogComplete: true
    });
    assert.equal(counts.videos, 100);
    assert.equal(decision.published, true);
});

test("unchanged series stay cached except for one rotating slice; force-full refreshes all", () => {
    const days = 3;
    const ids = ["il_kan_digital_13779", "il_kan_digital_13871", "il_kan_digital_100", "il_kan_digital_200"];
    const start = new Date(Date.UTC(2026, 0, 1));
    for (const id of ids) {
        const dueDays = [];
        for (let offset = 0; offset < days; offset++) {
            const now = new Date(start.getTime() + offset * 86400000);
            if (KanDigitalScraper.seriesDueForRefresh(id, { now, forceRefreshDays: days })) dueDays.push(offset);
        }
        assert.equal(dueDays.length, 1, id);
    }

    const scraper = new KanDigitalScraper();
    scraper.incrementalMode = true;
    scraper.scrapeMode = "incremental";
    const id = "il_kan_digital_13779";
    const quiet = new Date(start.getTime());
    while (KanDigitalScraper.seriesDueForRefresh(id, { now: quiet, forceRefreshDays: days })) {
        quiet.setTime(quiet.getTime() + 86400000);
    }
    scraper.refreshClock = quiet;
    scraper.previousCatalogOverride = {
        data: {
            [id]: seriesRow(id, 4)
        }
    };
    return scraper.seedPreviousCatalog().then(async () => {
        assert.equal(scraper.shouldReuseCachedSeries(id), true);
        const result = await scraper.processOneDigitalSeries({
            Url: "https://www.kan.org.il/content/kan/kan-11/p-13779/",
            Image: "",
            ImageAlt: "",
            Description: ""
        }, "kan11_lobby");
        assert.equal(result.cached, true);
        assert.equal(scraper.getJsonObject()[id].meta.videos.length, 4);
        assert.equal(scraper.alreadyHandled(id), true);

        const due = new Date(quiet.getTime());
        while (!KanDigitalScraper.seriesDueForRefresh(id, { now: due, forceRefreshDays: days })) {
            due.setTime(due.getTime() + 86400000);
        }
        scraper.refreshClock = due;
        assert.equal(scraper.shouldReuseCachedSeries(id), false);

        scraper.incrementalMode = true;
        scraper.scrapeMode = "full";
        scraper.refreshClock = quiet;
        assert.equal(scraper.shouldReuseCachedSeries(id), true);

        scraper.incrementalMode = false;
        scraper.scrapeMode = "force-full";
        scraper.refreshClock = quiet;
        assert.equal(scraper.shouldReuseCachedSeries(id), false);
    });
});

function episode(season, n) {
    return {
        season,
        episode: n,
        name: `פרק ${n}`,
        episodeLink: `https://www.kan.org.il/content/kan/kan-11/p-1/s${season}/${n}/`
    };
}

test("a shorter, empty, or blocked rescrape keeps the seeded episodes", () => {
    const seeded = [1, 2, 3, 4].map((n) => episode(1, n));
    const shorter = mergeSeededVideos(seeded.slice(0, 1), seeded, {});
    assert.equal(shorter.length, 4);
    assert.ok(shorter.some((video) => video.episodeLink.endsWith("/4/")));

    const empty = mergeSeededVideos([], seeded, {});
    assert.equal(empty.length, 4);

    const blocked = mergeSeededVideos([], seeded, { keepPrevious: true });
    assert.deepEqual(blocked.map((video) => video.episodeLink), seeded.map((video) => video.episodeLink));

    const withFailedSeason = mergeSeededVideos(
        [episode(2, 1)],
        seeded.concat([episode(2, 9)]),
        { failedSeasons: [2] }
    );
    assert.ok(withFailedSeason.some((video) => video.episodeLink.endsWith("/s1/4/")));
    assert.ok(withFailedSeason.some((video) => video.episodeLink.endsWith("/s2/9/")));
    assert.ok(withFailedSeason.some((video) => video.episodeLink.endsWith("/s2/1/")));
});

test("mode=full stays incremental for kanDigital; force-full does not", () => {
    const scraper = new KanDigitalScraper();
    assert.equal(scraper.determineScrapeMode("full"), true);
    assert.equal(scraper.determineScrapeMode("auto"), true);
    assert.equal(scraper.determineScrapeMode("incremental"), true);
    assert.equal(scraper.determineScrapeMode("force-full"), false);
    const previous = process.env.KAN_DIGITAL_FORCE_FULL;
    process.env.KAN_DIGITAL_FORCE_FULL = "1";
    try {
        assert.equal(scraper.determineScrapeMode("full"), false);
    } finally {
        if (previous === undefined) delete process.env.KAN_DIGITAL_FORCE_FULL;
        else process.env.KAN_DIGITAL_FORCE_FULL = previous;
    }
});

test("delta summary counts new, updated, and skipped series", async () => {
    const scraper = new KanDigitalScraper();
    scraper.previousCatalogOverride = { data: { "kept-0": seriesRow("kept-0", 4) } };
    await scraper.seedPreviousCatalog();
    scraper.recordSeriesDelta("kept-0", "kept-0", 4);
    scraper.recordSeriesDelta("new-1", "new-1", 2);
    scraper.deltaTracker.skipSeries();
    const summary = scraper.deltaTracker.getSummary();
    assert.equal(summary.updatedSeries, 1);
    assert.equal(summary.newSeries, 1);
    assert.equal(summary.skippedSeries, 1);
    assert.equal(summary.totalChanges, 2);
});

test("kanDigital keeps incremental mode without a scrape-state database", async () => {
    const scraper = new KanDigitalScraper();
    scraper.incrementalMode = true;
    await scraper.initializeStateManager();
    assert.equal(scraper.incrementalMode, true);
});

function loadPublishedDigitalCatalog() {
    const zipPath = path.join(__dirname, "..", "output", "stremio-kandigital.zip");
    const zip = new AdmZip(zipPath);
    const entry = zip.getEntries().find((item) => item.entryName.endsWith(".json"));
    assert.ok(entry, "published kandigital zip should contain a json catalog");
    const catalog = JSON.parse(zip.readAsText(entry));
    const data = catalog.data && typeof catalog.data === "object" ? catalog.data : catalog;
    assert.ok(Object.keys(data).length > 0, "published kandigital zip should contain series");
    return data;
}

function pickPublishedSeries(data) {
    for (const [id, series] of Object.entries(data)) {
        const videos = series && series.meta && series.meta.videos;
        if (id && series && series.link && Array.isArray(videos) && videos.length > 0) {
            return { id, series };
        }
    }
    throw new Error("published kandigital zip has no series with videos");
}

function quietDayFor(seriesId, days = 3) {
    const quiet = new Date(Date.UTC(2026, 0, 1));
    while (KanDigitalScraper.seriesDueForRefresh(seriesId, { now: quiet, forceRefreshDays: days })) {
        quiet.setTime(quiet.getTime() + 86400000);
    }
    return quiet;
}

test("nightly mode=full reuses a published series; force-full and KAN_DIGITAL_FORCE_FULL do not", async () => {
    const data = loadPublishedDigitalCatalog();
    const { id, series } = pickPublishedSeries(data);
    const videoCount = series.meta.videos.length;
    const quiet = quietDayFor(id);
    const firstReleased = series.meta.videos[0].released;

    const nightly = new KanDigitalScraper();
    nightly.scrapeMode = "full";
    nightly.incrementalMode = nightly.determineScrapeMode("full");
    assert.equal(nightly.incrementalMode, true);
    nightly.refreshClock = quiet;
    nightly.previousCatalogOverride = { data: { [id]: series } };
    await nightly.seedPreviousCatalog();
    assert.equal(nightly.shouldReuseCachedSeries(id), true);
    const result = await nightly.processOneDigitalSeries({
        Url: series.link,
        Image: "",
        ImageAlt: series.name || "",
        Description: ""
    }, "kan11_lobby");
    assert.equal(result.cached, true);
    assert.equal(nightly.getJsonObject()[id].meta.videos.length, videoCount);
    assert.equal(nightly.getJsonObject()[id].meta.videos[0].released, firstReleased);

    const forced = new KanDigitalScraper();
    forced.scrapeMode = "force-full";
    forced.incrementalMode = forced.determineScrapeMode("force-full");
    assert.equal(forced.incrementalMode, false);
    forced.refreshClock = quiet;
    forced.previousCatalogOverride = { data: { [id]: series } };
    await forced.seedPreviousCatalog();
    assert.equal(forced.shouldReuseCachedSeries(id), false);

    const previous = process.env.KAN_DIGITAL_FORCE_FULL;
    process.env.KAN_DIGITAL_FORCE_FULL = "1";
    try {
        const envForced = new KanDigitalScraper();
        envForced.scrapeMode = "full";
        envForced.incrementalMode = envForced.determineScrapeMode("full");
        assert.equal(envForced.incrementalMode, false);
        envForced.refreshClock = quiet;
        envForced.previousCatalogOverride = { data: { [id]: series } };
        await envForced.seedPreviousCatalog();
        assert.equal(envForced.shouldReuseCachedSeries(id), false);
    } finally {
        if (previous === undefined) delete process.env.KAN_DIGITAL_FORCE_FULL;
        else process.env.KAN_DIGITAL_FORCE_FULL = previous;
    }
});
