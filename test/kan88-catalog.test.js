const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { parse } = require("node-html-parser");
const { KAN_BASE_URL } = require("../classes/constants");
const Kan88Scraper = require("../classes/Kan88Scraper");

const SERIES_PAGE = `
    <div class="card card-row">
        <a class="card-body" href="https://www.kan.org.il/content/kan/podcasts/kan88/madonna/886976/">
            <h3 class="card-title">מדונה | פרק 4</h3>
            <div class="description">אחרון</div>
        </a>
    </div>
    <div class="card card-row">
        <a class="card-body" href="https://www.kan.org.il/content/kan/podcasts/kan88/madonna/2/">
            <h3 class="card-title">מדונה | פרק 2</h3>
            <div class="description">שני</div>
        </a>
    </div>`;

const LOBBY_CARD = `
    <div class="card card-row">
        <a class="card-img card-media" href="https://www.kan.org.il/content/kan/podcasts/kan88/madonna/">
            <img class="img-full" src="/media/madonna.jpg?width=10" alt="מדונה" title="מדונה - השנים הראשונות.כאן">
        </a>
        <a class="card-body" href="https://www.kan.org.il/content/kan/podcasts/kan88/madonna/">
            <h3 class="card-title">מדונה - השנים הראשונות</h3>
            <div class="description">מיני סדרה</div>
        </a>
    </div>`;

test("a Kan 88 series is stored with the addon catalog subtype and its episodes", async () => {
    const scraper = new Kan88Scraper();
    scraper.fetchKanPage = async () => parse(SERIES_PAGE);
    const card = parse(LOBBY_CARD).querySelector("div.card.card-row");

    const result = await scraper.processOnePodcast(card);
    const series = Object.values(scraper.getJsonObject());

    assert.equal(series.length, 1);
    assert.equal(series[0].subtype, "8");
    assert.equal(series[0].type, "Podcasts");
    assert.equal(series[0].name, "מדונה - השנים הראשונות");
    assert.equal(series[0].meta.videos.length, 2);
    assert.equal(series[0].meta.videos[0].episode, 2);
    assert.match(series[0].meta.videos[0].episodeLink, /886976/);
    assert.equal(result.episodeCount, 2);
});

test("episode page 2 is requested, not skipped by the old continue", async () => {
    const scraper = new Kan88Scraper();
    const requested = [];
    const page1 = parse(`
        <li class="pagination-page__item" data-num="2" title="Last page"></li>
        <div class="card card-row">
            <a class="card-body" href="https://www.kan.org.il/content/kan/podcasts/kan88/madonna/9/">
                <h3 class="card-title">פרק 9</h3>
                <div class="description"></div>
            </a>
        </div>`);
    const page2 = parse(`
        <div class="card card-row">
            <a class="card-body" href="https://www.kan.org.il/content/kan/podcasts/kan88/madonna/1/">
                <h3 class="card-title">פרק 1</h3>
                <div class="description"></div>
            </a>
        </div>`);
    scraper.fetchKanPage = async (url) => {
        requested.push(url);
        return String(url).includes("page=2") ? page2 : page1;
    };

    const count = await scraper.getpodcastEpisodeVideos(
        "https://www.kan.org.il/content/kan/podcasts/kan88/madonna/",
        "il_kan_kan88_1"
    );

    assert.deepEqual(requested, [
        "https://www.kan.org.il/content/kan/podcasts/kan88/madonna/",
        "https://www.kan.org.il/content/kan/podcasts/kan88/madonna/?page=2"
    ]);
    assert.equal(count, 2);
});

test("relative series and episode links are stored absolute with decoded Hebrew slugs", async () => {
    const seriesUrl = KAN_BASE_URL + "/content/kan/podcasts/kan88/רדיוהד/";
    const episodeUrl = KAN_BASE_URL + "/content/kan/podcasts/kan88/רדיוהד/5/";
    const httpEpisode = "http://www.kan.org.il/content/kan/podcasts/kan88/madonna/1/";
    const scraper = new Kan88Scraper();
    const requested = [];
    scraper.fetchKanPage = async (url) => {
        requested.push(url);
        return parse(`
            <div class="card card-row">
                <a class="card-body" href="/content/kan/podcasts/kan88/רדיוהד/">
                    <h3 class="card-title">רדיוהד</h3>
                    <div class="description">הסדרה</div>
                </a>
            </div>
            <div class="card card-row">
                <a class="card-body" href="/content/kan/podcasts/kan88/רדיוהד/5/">
                    <h3 class="card-title">פרק 5</h3>
                    <div class="description">אחרון</div>
                </a>
            </div>
            <div class="card card-row">
                <a class="card-body" href="${httpEpisode}">
                    <h3 class="card-title">מדונה</h3>
                    <div class="description">ישן</div>
                </a>
            </div>`);
    };
    const lobby = parse(`
        <div class="card card-row">
            <a class="card-body" href="/content/kan/podcasts/kan88/רדיוהד/">
                <h3 class="card-title">רדיוהד</h3>
                <div class="description">הסדרה</div>
            </a>
        </div>`).querySelector("div.card.card-row");

    const result = await scraper.processOnePodcast(lobby);
    const series = Object.values(scraper.getJsonObject());
    const links = series[0].meta.videos.map((video) => video.episodeLink);

    assert.deepEqual(requested, [seriesUrl]);
    assert.equal(series.length, 1);
    assert.equal(series[0].link, seriesUrl);
    assert.equal(series[0].meta.link, seriesUrl);
    assert.equal(series[0].link.includes("%"), false);
    assert.equal(result.episodeCount, 2);
    assert.ok(links.includes(episodeUrl));
    assert.ok(links.includes(httpEpisode));
    assert.equal(links.some((link) => link.includes("%")), false);
});

test("relative and absolute series hrefs dedupe as the same absolute URL", () => {
    const seriesUrl = KAN_BASE_URL + "/content/kan/podcasts/kan88/רדיוהד/";
    const scraper = new Kan88Scraper();
    const cards = parse(`
        <div class="card card-row"><a href="/content/kan/podcasts/kan88/רדיוהד/">a</a></div>
        <div class="card card-row"><a href="${seriesUrl}">b</a></div>
        <div class="card card-row" href="http://www.kan.org.il/content/kan/podcasts/kan88/madonna/"></div>
    `).querySelectorAll("div.card.card-row");

    assert.equal(scraper.getPodcastLink(cards[0]), seriesUrl);
    assert.equal(scraper.getPodcastLink(cards[0]), scraper.getPodcastLink(cards[1]));
    assert.equal(
        scraper.getPodcastLink(cards[2]),
        "http://www.kan.org.il/content/kan/podcasts/kan88/madonna/"
    );
});

test("a relative episode href extracted from the card is stored absolute", async () => {
    const scraper = new Kan88Scraper();
    const id = "il_kan_kan88_radiohead";
    const episodeUrl = KAN_BASE_URL + "/content/kan/podcasts/kan88/רדיוהד/3/";
    scraper.addToJsonObject(id, "רדיוהד", KAN_BASE_URL + "/content/kan/podcasts/kan88/רדיוהד/", "", "", [], [], "8", "Podcasts");
    const legacy = parse(`
        <div class="card card-row">
            <a class="card-img card-media" href="/content/kan/podcasts/kan88/רדיוהד/3/">
                <img class="img-full" src="/media/a.jpg">
            </a>
            <h3 class="card-title">פרק 3: רעש</h3>
            <div class="description">תיאור</div>
        </div>`).querySelector("div.card.card-row");
    const fallback = parse(`
        <div class="card card-row">
            <a class="card-body" href="/content/kan/podcasts/kan88/רדיוהד/4/">
                <h3 class="card-title">פרק 4</h3>
            </a>
        </div>`).querySelector("div.card.card-row");

    await scraper.processOneKan88Episode({ episode: legacy, stream: [], episodeNo: 3 }, id);
    await scraper.processOneKan88Episode({
        episode: fallback,
        stream: [],
        episodeNo: 4,
        _preProcessed: true,
        _title: "פרק 4",
        _description: "",
        _imageUrl: "",
        _released: "",
        _episodeLink: ""
    }, id);

    const videos = scraper.getJsonObject()[id].meta.videos;
    assert.equal(videos[0].episodeLink, episodeUrl);
    assert.equal(videos[0].episodeLink.includes("%"), false);
    assert.equal(videos[1].episodeLink, KAN_BASE_URL + "/content/kan/podcasts/kan88/רדיוהד/4/");
});

test("a lobby page that does not load aborts before any series are saved", async () => {
    const scraper = new Kan88Scraper();
    const lobby = parse(fs.readFileSync(path.join(__dirname, "fixtures/kan88-lobby.html"), "utf8"));
    scraper.fetchKanPage = async (url) => String(url).includes("page=2") ? null : lobby;

    await assert.rejects(() => scraper.crawlKan88(), /lobby page 2/);
    assert.equal(Object.keys(scraper.getJsonObject()).length, 0);
});
