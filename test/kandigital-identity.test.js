"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const KanDigitalScraper = require("../classes/KanDigitalScraper");
const { mobileTitle, matchesDigitalIdentity, reconcileDigitalObservation } = require("../classes/kanDigitalIdentity");
const { measureCatalog, seriesVideoDrops } = require("../classes/catalogGate");

const id = "il_kan_digital_1234";
const canonical = "https://www.kan.org.il/content/kan/kan-11/p-1234/";
const alias = "https://www.kan.org.il/content/kan/digital/p-1234/";
const episode = (n, link = canonical) => ({
    id: id + ":1:" + n, season: 1, episode: n, name: "Episode " + n, episodeLink: link + (1000 + n) + "/"
});
const original = [episode(1), episode(2), episode(3)];
const seed = {id, name: "Example Series", link: canonical, meta: {
    id, name: "Example Series", link: canonical, poster: "seed.jpg", description: "Published description", videos: original
}};
function observation(pageUrl, title, videos, evidenceVideos = videos) {
    return {id, pageUrl, title, titleEvidence: title, poster: "alias.jpg",
        description: "", genres: [], videos, evidenceVideos};
}
test("malformed poster metadata does not replace a previously published identity", async () => {
    const scraper = new KanDigitalScraper();
    scraper.previousCatalogOverride = {data:{[id]:seed}};
    await scraper.seedPreviousCatalog();
    assert.equal(mobileTitle({title:"Example Series"}, {ImageAlt:"Poster Image Small 239X360"}), "Example Series");
    assert.equal(mobileTitle({}, {ImageAlt:"Poster Image Small 239X360",TitleHint:"..."}), "");
    scraper.commitDigitalObservation(observation(canonical, "Example Series", original), "kan11_lobby");
    scraper.commitDigitalObservation(observation(alias, "Poster Image Small 239X360", [
        episode(1, alias), {...episode(4, alias), id:original[0].id, episode:1}
    ]), "kan11_lobby");
    const row = scraper.getJsonObject()[id];
    assert.equal(row.name, seed.name);
    assert.equal(row.link, seed.link);
    assert.equal(row.meta.description, seed.meta.description);
    assert.equal(row.meta.videos.length, 4);
    assert.deepEqual(row.meta.videos.slice(0,3).map(v=>v.id), original.map(v=>v.id));
    assert.equal(new Set(row.meta.videos.map(v=>v.id)).size, 4);
    assert.equal(seriesVideoDrops(measureCatalog({[id]:seed}), measureCatalog(scraper.getJsonObject())).length, 0);
});
test("validated alias first preserves seed identity independently of completion order", () => {
    const row = reconcileDigitalObservation(seed, observation(alias, "...", original.map((_,i)=>episode(i+1, alias))), false);
    assert.equal(row.title, seed.name);
    assert.equal(row.pageUrl, seed.link);
    assert.equal(row.poster, seed.meta.poster);
    assert.deepEqual(row.videos.map(v=>v.id), original.map(v=>v.id));
});
test("numeric-ID collisions do not establish identity even with seeded videos present", () => {
    const other = observation("https://www.kan.org.il/content/kan/kan-11/p-4321/", "Other", original, []);
    assert.equal(matchesDigitalIdentity(seed,other),false);
    assert.equal(reconcileDigitalObservation(seed,other,true),null);
    const ambiguous = observation("https://www.kan.org.il/content/kan/kan-11/other1234/", "Other", original, []);
    assert.equal(reconcileDigitalObservation(seed,ambiguous,true),null);
});
test("a genuine first-observation loss remains visible to publication guard", () => {
    const row = reconcileDigitalObservation(seed, observation(canonical,seed.name,[original[0]]),false);
    const next = {[id]: {...seed, meta:{...seed.meta, videos:row.videos}}};
    assert.equal(row.videos.length,1);
    assert.equal(seriesVideoDrops(measureCatalog({[id]:seed}), measureCatalog(next))[0].current,1);
});

test("actual mobile processing consolidates repeat results without fetching HTML", async () => {
    const mobileCatalog = require("../classes/kanMobileCatalog");
    const previous = mobileCatalog.programForSeries;
    const scraper = new KanDigitalScraper();
    scraper.incrementalMode = false;
    scraper.previousCatalogOverride = {data:{[id]:seed}};
    await scraper.seedPreviousCatalog();
    try {
        let observed = original.map(video => ({url:video.episodeLink,title:video.name}));
        mobileCatalog.programForSeries = async () => ({title:"Example Series",episodes:observed});
        await scraper.processOneDigitalSeries({Url:canonical, Image:"", ImageAlt:"Example Series"}, "kan11_lobby");
        observed = original.concat(episode(4)).map(video => ({url:video.episodeLink,title:video.name}));
        mobileCatalog.programForSeries = async () => ({title:"",episodes:observed});
        await scraper.processOneDigitalSeries({Url:alias, Image:"", ImageAlt:"Poster Image Small 239X360"}, "kan11_lobby");
        const row = scraper.getJsonObject()[id];
        assert.equal(row.name,seed.name);
        assert.equal(row.link,seed.link);
        assert.equal(row.meta.videos.length,4);
        assert.deepEqual(row.meta.videos.slice(0,3).map(video=>video.id),original.map(video=>video.id));
    } finally {
        mobileCatalog.programForSeries = previous;
    }
});

test("episodes omitted in first observation recover their original published ids in later alias", async () => {
    const scraper = new KanDigitalScraper();
    scraper.previousCatalogOverride = {data:{[id]:seed}};
    await scraper.seedPreviousCatalog();
    scraper.commitDigitalObservation(observation(canonical,seed.name,[original[0], {...episode(4),episode:2,id:original[1].id}]), "kan11_lobby");
    scraper.commitDigitalObservation(observation(alias,seed.name,[{...episode(2,alias),episode:5,id:id+":1:5"}]), "kan11_lobby");
    const row = scraper.getJsonObject()[id];
    assert.equal(row.meta.videos.find(v=>v.episodeLink.includes("/1002/")).id,original[1].id);
    assert.equal(new Set(row.meta.videos.map(v=>v.id)).size,3);
});
