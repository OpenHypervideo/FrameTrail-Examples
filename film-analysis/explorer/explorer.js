/* Annotation Explorer: a rebuild of the AdA project's Annotation Explorer (https://github.com/ProjectAdA/public) on FrameTrail, for the six films of this example. It reads the example's _data folder and explorer/index.json (written by plans/film-analysis/build_data.py), searches in the page, and shows each result in a FrameTrail instance that gets its film and the matching annotations as inline data. No library, no request to another host.

   Addresses are the original's: ?r[]=<query>&ui=<k legend, f colors, h scale, c charts>&unit=movie|scene&view=movie|list&pt=<types that come first>, with AdA's numbers for films, types and values:
     m_<film>_<scene numbers joined by - | n>_<type numbers, a (automated) and c (corpus analysis) joined by - | n>
     t_<films joined by - | n>_<text>_<w whole words | s>_n
     v_<films joined by - | n>_<value numbers: - is OR, -- is AND>

   It reaches into FrameTrail's internals: the modules HypervideoModel and AnnotationsController (through an extension it registers), the two libraries FrameTrail brings along for sorting and dragging (Sortable, interact.js: see "Letting go of an instance"), and in explorer.css the class names of the player and of Timelines views. Check all of it after an upgrade of the build in ../frametrail/. */

(function () {

    'use strict';

    var DATA = './_data/';

    var S = {
        index: null, defs: null, config: null, resources: null,
        films: {},              // id -> the film's entry of index.json
        filmOrder: [],
        types: {},              // group tag id -> { id, label, fullName, number, level, rank, values: [tag ids] }
        typeOrder: [],
        loaded: {},             // film id -> Promise of { hv, vtt, records }
        queries: [],
        view: 'movie', unit: 'movie', sort: 'movie',
        ui: { legend: true, colors: true, scale: false, charts: true },
        priority: [],           // group tag ids that come first in the timelines
        off: { scenes: new Set(), tags: new Set() },    // what the trees have unticked
        sceneFilter: {},        // film id -> scene index, the scene a movie's player is limited to
        items: [], page: 0, zoom: 1,
        players: {},            // item index -> { inst, key }
        engines: [],            // the hidden instances that draw the list's rows
        token: 0, address: null, fields: {}
    };

    var modules = {};           // instance key -> FrameTrail's internal instance (with module())
    var counter = 0;

    FrameTrail.registerExtension('explorer', function (ft) {
        return { init: function (settings) { if (settings && settings.key) { modules[settings.key] = ft; } } };
    });


    /* ------------------------------------------------------------------------------------------------------------
       Helpers
       ------------------------------------------------------------------------------------------------------------ */

    function $(selector, root) { return (root || document).querySelector(selector); }
    function $$(selector, root) { return Array.prototype.slice.call((root || document).querySelectorAll(selector)); }

    function el(tag, attributes, children) {
        var node = document.createElement(tag);
        Object.keys(attributes || {}).forEach(function (key) {
            var value = attributes[key];
            if (value === null || value === undefined || value === false) { return; }
            if (key === 'text') { node.textContent = value; }
            else if (key === 'class') { node.className = value; }
            else if (key.slice(0, 2) === 'on') { node.addEventListener(key.slice(2), value); }
            else { node.setAttribute(key, value === true ? '' : value); }
        });
        (children || []).forEach(function (child) { if (child) { node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child); } });
        return node;
    }

    function getJSON(url) {
        return fetch(url).then(function (response) {
            if (!response.ok) { throw new Error(url + ': ' + response.status); }
            return response.json();
        });
    }

    function getText(url) {
        return fetch(url).then(function (response) {
            if (!response.ok) { throw new Error(url + ': ' + response.status); }
            return response.text();
        });
    }

    function clone(value) { return JSON.parse(JSON.stringify(value)); }

    var ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#x27': "'" };
    function unescapeHTML(text) { return text.replace(/&(amp|lt|gt|quot|#39|#x27);/g, function (m, name) { return ENTITIES[name]; }); }

    // The text of an annotation: the build stores it as escaped HTML of escaped text, in one paragraph with <br> for line breaks
    function plainText(stored) {
        var html = unescapeHTML(stored || '').replace(/^<p>/, '').replace(/<\/p>$/, '').replace(/<br\s*\/?>/g, '\n');
        return unescapeHTML(html);
    }

    function clock(seconds) {
        var s = Math.max(0, Math.round(seconds)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
        return (h ? h + ':' + (m < 10 ? '0' : '') : '') + m + ':' + (r < 10 ? '0' : '') + r;
    }

    function busy(text) {
        $('#xpLoadingText').textContent = text || 'Loading …';
        $('#xpLoading').hidden = false;
    }
    function idle() { $('#xpLoading').hidden = true; }

    // Lets the page paint (the loading note) before work that blocks it
    function breathe() { return new Promise(function (resolve) { requestAnimationFrame(function () { setTimeout(resolve, 0); }); }); }


    /* ------------------------------------------------------------------------------------------------------------
       Data
       ------------------------------------------------------------------------------------------------------------ */

    // The scenes an annotation belongs to, as AdA's server grouped them (checked against the exports): every scene it overlaps by more than a frame (0.04 s), or lies in entirely (a detected cut is 0.033 s long)
    function scenesOf(film, start, end) {
        var found = [], best = -1, bestOverlap = -Infinity, length = end - start;
        film.scenes.forEach(function (scene, i) {
            var overlap = Math.min(end, scene.end) - Math.max(start, scene.start);
            if (overlap > 0.04 || (overlap > 0 && overlap >= length - 1e-6)) { found.push(i); }
            if (overlap > bestOverlap) { bestOverlap = overlap; best = i; }
        });
        return found.length ? found : [best];     // between two scenes or after the last one: the nearest
    }

    function toRecord(film, annotation) {
        var span = /^t=([\d.]+),([\d.]+)/.exec(annotation.target.selector.value),
            start = parseFloat(span[1]), end = parseFloat(span[2]),
            tags = annotation['frametrail:tags'] || [],
            definition = S.defs[tags[0]] || {},
            graph = !!annotation['frametrail:graphdata'],
            text = graph ? '' : plainText(annotation.body['frametrail:attributes'].text);
        return {
            key: film.id + '|' + annotation.id, film: film.id, start: start, end: end,
            tags: tags, group: definition.group || tags[0],
            text: text, lower: text.toLowerCase(),
            scenes: scenesOf(film, start, end), raw: annotation
        };
    }

    function loadFilm(id) {
        if (!S.loaded[id]) {
            var film = S.films[id], base = DATA + 'hypervideos/' + id + '/';
            S.loaded[id] = Promise.all([getJSON(base + 'hypervideo.json'), getJSON(base + 'annotations/_index.json')]).then(function (got) {
                var hv = got[0], files = Object.keys(got[1].annotationfiles || {}), subtitle = (hv.subtitles || [])[0];
                return Promise.all([
                    Promise.all(files.map(function (file) { return getJSON(base + 'annotations/' + file + '.json'); })),
                    subtitle ? getText(base + 'subtitles/' + subtitle.src) : null
                ]).then(function (rest) {
                    var records = [];
                    rest[0].forEach(function (list) { list.forEach(function (annotation) { records.push(toRecord(film, annotation)); }); });
                    records.sort(function (a, b) { return a.start - b.start || a.end - b.end; });
                    return { hv: hv, vtt: rest[1], language: subtitle ? subtitle.srclang : null, records: records };
                });
            });
            S.loaded[id].catch(function () { delete S.loaded[id]; });
        }
        return S.loaded[id];
    }

    function loadFilms(ids) {
        var missing = ids.filter(function (id) { return !S.loaded[id]; });
        if (missing.length) { busy('Loading ' + (missing.length === 1 ? S.films[missing[0]].title : missing.length + ' films') + ' …'); }
        return Promise.all(ids.map(loadFilm));
    }


    /* ------------------------------------------------------------------------------------------------------------
       Queries
       ------------------------------------------------------------------------------------------------------------ */

    // The types a movie query asks for: null (all), or a set of group ids from 'a' (automated), 'c' (corpus analysis) and single types
    function typeSet(tokens) {
        if (!tokens || !tokens.length) { return null; }
        var set = new Set();
        tokens.forEach(function (token) {
            if (token === 'a') { S.index.autoTypes.forEach(function (t) { set.add(t); }); }
            else if (token === 'c') { S.index.corpusTypes.forEach(function (t) { set.add(t); }); }
            else { set.add(token); }
        });
        return set;
    }

    function wordTest(term, whole) {
        var lower = term.toLowerCase();
        if (!whole) { return function (record) { return record.lower.indexOf(lower) !== -1; }; }
        var escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), expression;
        try { expression = new RegExp('(?<![\\p{L}\\p{N}_])' + escaped + '(?![\\p{L}\\p{N}_])', 'iu'); }
        catch (e) { expression = new RegExp('\\b' + escaped + '\\b', 'i'); }
        return function (record) { return record.lower.indexOf(lower) !== -1 && expression.test(record.text); };
    }

    // Value search: values in one field are alternatives, fields must hold at the same time. Found are the annotations of one film whose time spans share a moment, one from each field (with two fields: every pair that overlaps, which is what AdA's server returned).
    function valueMatches(records, fields) {
        var sets = fields.map(function (values) {
            return records.filter(function (record) { return record.tags.some(function (tag) { return values.indexOf(tag) !== -1; }); });
        });
        if (sets.some(function (set) { return !set.length; })) { return []; }
        var partial = sets[0].map(function (record) { return { start: record.start, end: record.end, members: [record] }; });
        for (var i = 1; i < sets.length; i++) {
            var next = [];
            partial.forEach(function (p) {
                sets[i].forEach(function (record) {
                    var start = Math.max(p.start, record.start), end = Math.min(p.end, record.end);
                    if (end - start > 0) { next.push({ start: start, end: end, members: p.members.concat(record) }); }
                });
            });
            partial = next;
        }
        var found = new Map();
        partial.forEach(function (p) { p.members.forEach(function (record) { found.set(record.key, record); }); });
        return Array.from(found.values());
    }

    function runQuery(query) {
        var films = query.kind === 'm' ? [query.film] : (query.films || S.filmOrder);
        return loadFilms(films).then(function (loaded) {
            var records = [];
            if (query.kind === 'm') {
                var types = typeSet(query.types), scenes = query.scenes;
                records = loaded[0].records.filter(function (record) {
                    return (!types || types.has(record.group)) && (!scenes || record.scenes.some(function (i) { return scenes.indexOf(i) !== -1; }));
                });
            } else if (query.kind === 't') {
                var test = wordTest(query.text, query.whole);
                loaded.forEach(function (film) { film.records.forEach(function (record) { if (record.text && test(record)) { records.push(record); } }); });
            } else if (query.kind === 'v') {
                loaded.forEach(function (film) { records = records.concat(valueMatches(film.records, query.fields)); });
            }
            query.records = records;
            return query;
        });
    }

    function typeName(token) {
        return token === 'a' ? 'Auto Types' : token === 'c' ? 'Corpus Analysis Types' : S.types[token] ? S.types[token].label : token;
    }

    function valueName(tag) {
        var definition = S.defs[tag] || {}, type = S.types[definition.group];
        return (type ? type.label + ' - ' : '') + (definition.label || tag);
    }

    function filmsName(films) {
        return films ? films.map(function (id) { return S.films[id].title; }).join(', ') : 'All Movies';
    }

    function queryLabel(query) {
        if (query.kind === 'm') {
            var film = S.films[query.film];
            return film.title
                + (query.scenes ? ' ' + query.scenes.map(function (i) { return '(' + film.scenes[i].number + ')'; }).join(' ') : '')
                + ' – ' + (query.types && query.types.length ? query.types.map(typeName).join(', ') : 'All Types');
        }
        if (query.kind === 't') { return filmsName(query.films) + ': ' + query.text + (query.whole ? ' (whole words)' : ''); }
        return (query.films ? filmsName(query.films) + ': ' : '') + query.fields.map(function (values) {
            return '(' + values.map(valueName).join(' OR ') + ')';
        }).join(' AND ');
    }

    var QUERY_ICONS = { m: 'icon-hypervideo', t: 'icon-search', v: 'icon-tag' };

    function addQueries(queries) {
        if (!queries.length) { return Promise.resolve(); }
        var chain = Promise.resolve();
        queries.forEach(function (query) {
            chain = chain.then(function () { return runQuery(query); }).then(function () { S.queries.push(query); });
        });
        return chain.then(function () {
            resetFilters();
            changed();
        }).catch(failed);
    }

    function failed(error) {
        idle();
        console.error(error);
        alert('The data could not be loaded: ' + error.message);
    }

    function resetFilters() {
        S.off.scenes.clear();
        S.off.tags.clear();
        S.sceneFilter = {};
        S.page = 0;
    }

    // All records of all queries, each once; and for each the scenes it was found in: the scenes it belongs to, or of those only the ones a query for single scenes asked for
    var foundIn = new Map();

    function union() {
        var found = new Map();
        foundIn = new Map();
        S.queries.forEach(function (query) {
            var asked = query.kind === 'm' ? query.scenes : null;
            query.records.forEach(function (record) {
                var scenes = foundIn.get(record.key);
                if (!scenes) { scenes = []; foundIn.set(record.key, scenes); found.set(record.key, record); }
                record.scenes.forEach(function (i) { if ((!asked || asked.indexOf(i) !== -1) && scenes.indexOf(i) === -1) { scenes.push(i); } });
            });
        });
        return Array.from(found.values());
    }

    function scenesFound(record) { return foundIn.get(record.key) || record.scenes; }

    function passes(record) {
        return scenesFound(record).some(function (i) { return !S.off.scenes.has(record.film + ':' + i); })
            && record.tags.some(function (tag) { return !S.off.tags.has(tag); });
    }


    /* ------------------------------------------------------------------------------------------------------------
       Fields that take several entries
       ------------------------------------------------------------------------------------------------------------ */

    function tokenField(root, settings) {

        var chosen = [], active = -1, shown = [];
        var chips = el('span', { 'class': 'xpChips' }),
            input = el('input', { type: 'text', placeholder: settings.placeholder || '', autocomplete: 'off', spellcheck: 'false' }),
            list  = el('ul', { 'class': 'xpSuggest', hidden: true });
        root.classList.add('xpField');
        root.appendChild(chips); root.appendChild(input); root.appendChild(list);

        function label(id) {
            var option = settings.options().filter(function (o) { return o.id === id; })[0];
            return option ? (option.short || option.label) : id;
        }

        function renderChips() {
            chips.textContent = '';
            chosen.forEach(function (id) {
                chips.appendChild(el('span', { 'class': 'xpChip' }, [label(id), el('button', { type: 'button', title: 'Remove', text: '×', onclick: function () { remove(id); } })]));
            });
            input.placeholder = chosen.length ? '' : (settings.placeholder || '');
        }

        function renderList() {
            var term = input.value.trim().toLowerCase();
            shown = settings.options().filter(function (o) { return chosen.indexOf(o.id) === -1 && (!term || o.label.toLowerCase().indexOf(term) !== -1); }).slice(0, 200);
            list.textContent = '';
            shown.forEach(function (option, i) {
                list.appendChild(el('li', { 'class': (i === active ? 'active' : '') + (option.heading ? ' xpSuggestAll' : ''), text: option.label,
                    onmousedown: function (event) { event.preventDefault(); add(option.id); } }));
            });
            list.hidden = !shown.length;
        }

        function add(id) {
            if (chosen.indexOf(id) === -1) { chosen.push(id); }
            input.value = ''; active = -1;
            renderChips(); renderList();
            if (settings.onChange) { settings.onChange(); }
        }

        function remove(id) {
            chosen = chosen.filter(function (x) { return x !== id; });
            renderChips();
            if (settings.onChange) { settings.onChange(); }
        }

        input.addEventListener('focus', function () { active = -1; renderList(); });
        input.addEventListener('input', function () { active = -1; renderList(); });
        input.addEventListener('blur', function () { list.hidden = true; });
        input.addEventListener('keydown', function (event) {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                if (list.hidden) { renderList(); }
                active = Math.max(0, Math.min(shown.length - 1, active + (event.key === 'ArrowDown' ? 1 : -1)));
                renderList();
                var current = list.children[active];
                if (current) { current.scrollIntoView({ block: 'nearest' }); }
            } else if (event.key === 'Enter' && !list.hidden && shown.length && (active >= 0 || input.value.trim())) {
                event.preventDefault();
                add(shown[Math.max(0, active)].id);
            } else if (event.key === 'Escape') {
                list.hidden = true;
            } else if (event.key === 'Backspace' && !input.value && chosen.length) {
                remove(chosen[chosen.length - 1]);
            }
        });
        root.addEventListener('mousedown', function (event) { if (event.target === root || event.target === chips) { event.preventDefault(); input.focus(); } });

        return {
            get: function () { return chosen.slice(); },
            set: function (ids) { chosen = ids.slice(); renderChips(); },
            // Drops what is no longer on offer (scenes of a film that was taken out)
            prune: function () {
                var ids = settings.options().map(function (o) { return o.id; });
                chosen = chosen.filter(function (id) { return ids.indexOf(id) !== -1; });
                renderChips();
            }
        };

    }

    var CATEGORY = { 'Documentary': 'Doc', 'Feature Film': 'Feat', 'News': 'News' };

    function filmOptions() {
        return S.filmOrder.map(function (id) {
            var film = S.films[id];
            return { id: id, label: (CATEGORY[film.category] || film.category || '') + ' | ' + film.title + ' (' + film.annotations + ')', short: film.title };
        });
    }

    function sceneOptions() {
        var films = S.fields.movies.get(), options = [];
        (films.length ? films : S.filmOrder).forEach(function (id) {
            var film = S.films[id];
            options.push({ id: id + ':*', label: film.title + ' | -- All Scenes --', short: film.title + ' | all', heading: true });
            if (film.scenes.length > 1) {
                film.scenes.forEach(function (scene, i) {
                    options.push({ id: id + ':' + i, label: film.title + ' | ' + scene.number + ': ' + scene.title, short: film.title + ' | ' + scene.number });
                });
            }
        });
        return options;
    }

    function typeOptions() {
        var films = S.fields.movies.get();
        if (!films.length) { films = S.filmOrder; }
        var count = function (type) { return films.reduce(function (sum, id) { return sum + (S.films[id].counts[type] || 0); }, 0); };
        var options = [
            { id: 'n', label: '-- All Types --', short: 'All Types', heading: true },
            { id: 'c', label: '-- Corpus Analysis Types --', short: 'Corpus Analysis Types', heading: true },
            { id: 'a', label: '-- Auto Types --', short: 'Auto Types', heading: true }
        ];
        S.typeOrder.forEach(function (id) {
            var n = count(id);
            if (n) { options.push({ id: id, label: S.types[id].fullName + ' (' + n + ')', short: S.types[id].label }); }
        });
        return options;
    }

    function valueOptions() {
        var options = [];
        S.typeOrder.forEach(function (id) {
            S.types[id].values.forEach(function (tag) {
                options.push({ id: tag, label: S.types[id].fullName + ' - ' + S.defs[tag].label, short: S.types[id].label + ' - ' + S.defs[tag].label });
            });
        });
        return options;
    }

    var valueFields = [];

    function addValueField(values) {
        if (valueFields.length >= 5) { return; }
        var holder = el('div');
        $('#xpValueFields').appendChild(el('label', {}, [valueFields.length ? 'and at the same time' : 'Values (any of)', holder]));
        var field = tokenField(holder, { options: valueOptions, placeholder: 'Type - Value' });
        if (values) { field.set(values); }
        valueFields.push(field);
        $('#xpAddValue').hidden = valueFields.length >= 5;
    }

    function setupSearch() {

        S.fields.movies = tokenField($('[data-field="movies"]'), { options: filmOptions, placeholder: 'One or more movies', onChange: function () { S.fields.scenes.prune(); S.fields.types.prune(); } });
        S.fields.scenes = tokenField($('[data-field="scenes"]'), { options: sceneOptions, placeholder: 'All scenes' });
        S.fields.types  = tokenField($('[data-field="types"]'), { options: typeOptions, placeholder: 'All types' });
        S.fields.textMovies  = tokenField($('[data-field="textMovies"]'), { options: filmOptions, placeholder: 'All movies' });
        S.fields.valueMovies = tokenField($('[data-field="valueMovies"]'), { options: filmOptions, placeholder: 'All movies' });
        addValueField();
        $('#xpAddValue').addEventListener('click', function () { addValueField(); });

        $$('.xpTabs [role="tab"]').forEach(function (tab) {
            tab.addEventListener('click', function () {
                $$('.xpTabs [role="tab"]').forEach(function (other) { other.setAttribute('aria-selected', other === tab ? 'true' : 'false'); });
                $$('.xpPanel').forEach(function (panel) { panel.hidden = panel.getAttribute('data-panel') !== tab.getAttribute('data-tab'); });
            });
        });

        $('[data-panel="movie"]').addEventListener('submit', function (event) {
            event.preventDefault();
            var films = S.fields.movies.get(), scenes = S.fields.scenes.get(), types = S.fields.types.get();
            scenes.forEach(function (id) { var film = id.split(':')[0]; if (films.indexOf(film) === -1) { films.push(film); } });
            if (!films.length) { S.fields.movies.set([]); $('[data-field="movies"] input').focus(); return; }
            if (types.indexOf('n') !== -1) { types = []; }
            addQueries(films.map(function (id) {
                var own = scenes.filter(function (s) { return s.split(':')[0] === id; }),
                    all = !own.length || own.indexOf(id + ':*') !== -1;
                return { kind: 'm', film: id, scenes: all ? null : own.map(function (s) { return parseInt(s.split(':')[1], 10); }).sort(function (a, b) { return a - b; }), types: types.length ? types : null };
            }));
        });

        $('[data-panel="text"]').addEventListener('submit', function (event) {
            event.preventDefault();
            var text = $('#xpText').value.trim(), films = S.fields.textMovies.get();
            if (!text) { $('#xpText').focus(); return; }
            addQueries([{ kind: 't', films: films.length ? films : null, text: text, whole: $('#xpWhole').checked }]);
        });

        $('[data-panel="value"]').addEventListener('submit', function (event) {
            event.preventDefault();
            var fields = valueFields.map(function (field) { return field.get(); }).filter(function (values) { return values.length; }),
                films = S.fields.valueMovies.get();
            if (!fields.length) { $('#xpValueFields input').focus(); return; }
            addQueries([{ kind: 'v', films: films.length ? films : null, fields: fields }]);
        });

    }


    /* ------------------------------------------------------------------------------------------------------------
       Pills, header
       ------------------------------------------------------------------------------------------------------------ */

    function renderHeader() {
        var pills = $('#xpPills');
        pills.textContent = '';
        S.queries.forEach(function (query) {
            pills.appendChild(el('span', { 'class': 'xpPill', title: query.records.length + ' annotations' }, [
                el('span', { 'class': QUERY_ICONS[query.kind] }), queryLabel(query),
                el('button', { type: 'button', title: 'Remove this query', text: '×', onclick: function () {
                    S.queries = S.queries.filter(function (other) { return other !== query; });
                    resetFilters();
                    changed();
                } })
            ]));
        });
        $('#xpTools').hidden = !S.queries.length;
        $$('#xpTools [data-ui]').forEach(function (input) { input.checked = S.ui[input.getAttribute('data-ui')]; });
        $$('#xpTools [data-view]').forEach(function (button) { button.classList.toggle('active', button.getAttribute('data-view') === S.view); });
        $$('#xpTools [data-unit]').forEach(function (button) { button.classList.toggle('active', button.getAttribute('data-unit') === S.unit); });
        Object.keys(S.ui).forEach(function (key) { document.body.setAttribute('data-' + key, S.ui[key] ? 'true' : 'false'); });
        document.body.setAttribute('data-view', S.view);
    }

    function setupHeader() {
        $('#xpClear').addEventListener('click', function () { S.queries = []; resetFilters(); changed(); });
        $$('#xpTools [data-ui]').forEach(function (input) {
            input.addEventListener('change', function () { S.ui[input.getAttribute('data-ui')] = input.checked; renderHeader(); writeAddress(); });
        });
        $$('#xpTools [data-view]').forEach(function (button) {
            button.addEventListener('click', function () { if (S.view !== button.getAttribute('data-view')) { S.view = button.getAttribute('data-view'); S.page = 0; changed(); } });
        });
        $$('#xpTools [data-unit]').forEach(function (button) {
            button.addEventListener('click', function () { if (S.unit !== button.getAttribute('data-unit')) { S.unit = button.getAttribute('data-unit'); S.page = 0; S.sceneFilter = {}; changed(); } });
        });
        $('#xpSidebarToggle').addEventListener('click', function () { document.body.classList.toggle('xpSidebarClosed'); });
        $('#xpPrev').addEventListener('click', function () { turn(-1); });
        $('#xpNext').addEventListener('click', function () { turn(1); });
        setupOrderDialog();
    }


    /* ------------------------------------------------------------------------------------------------------------
       Trees: what of the results is shown
       ------------------------------------------------------------------------------------------------------------ */

    function treeNode(label, attributes, children) {
        var box = el('input', { type: 'checkbox', disabled: true }),
            node = el('li', attributes, [
                children ? el('button', { type: 'button', 'class': 'xpTwist', title: 'Open or close', onclick: function () { node.classList.toggle('open'); } }) : el('span', { 'class': 'xpTwist xpLeaf' }),
                el('label', { title: attributes.title || null }, [box, el('span', { 'class': 'xpNodeName', text: label }), el('span', { 'class': 'xpNodeCount' })]),
                children ? el('ul', {}, children) : null
            ]);
        node.removeAttribute('title');
        return node;
    }

    function setupTrees() {

        var categories = [];
        S.filmOrder.forEach(function (id) { if (categories.indexOf(S.films[id].category) === -1) { categories.push(S.films[id].category); } });
        var movieTree = $('#xpMovieTree');
        categories.forEach(function (category) {
            movieTree.appendChild(treeNode(category, { 'data-kind': 'category', 'class': 'open' }, S.filmOrder.filter(function (id) { return S.films[id].category === category; }).map(function (id) {
                var film = S.films[id];
                return treeNode(film.title, { 'data-kind': 'film', 'data-film': id, title: film.abstract }, film.scenes.map(function (scene, i) {
                    return treeNode(scene.number + ': ' + scene.title, { 'data-kind': 'scene', 'data-scene': id + ':' + i, title: clock(scene.start) + ' – ' + clock(scene.end) });
                }));
            })));
        });

        var typeTree = $('#xpTypeTree');
        S.index.levels.forEach(function (level) {
            typeTree.appendChild(treeNode(level.name, { 'data-kind': 'level', title: level.description }, level.types.map(function (entry) {
                var type = S.types[entry.id];
                return treeNode(type.label, { 'data-kind': 'type', 'data-type': type.id, title: S.defs[type.id].description }, type.values.length ? type.values.map(function (tag) {
                    return treeNode(S.defs[tag].label, { 'data-kind': 'value', 'data-tag': tag, title: S.defs[tag].description });
                }) : null);
            })));
        });

        // A tick on a node sets all the leaves below it
        [movieTree, typeTree].forEach(function (tree) {
            tree.addEventListener('change', function (event) {
                var node = event.target.closest('li'), on = event.target.checked;
                leavesOf(node).forEach(function (leaf) { setLeaf(leaf, on); });
                updateTrees();
                later();
            });
        });

        $$('.xpTreeLinks').forEach(function (links) {
            var tree = links.getAttribute('data-tree') === 'movies' ? movieTree : typeTree;
            links.addEventListener('click', function (event) {
                var action = event.target.getAttribute('data-do');
                if (action === 'all' || action === 'none') {
                    $$('li', tree).forEach(function (node) { if (isLeaf(node) && !$('input', node).disabled) { setLeaf(node, action === 'all'); } });
                    updateTrees();
                    later();
                } else if (action === 'open' || action === 'close') {
                    $$('li', tree).forEach(function (node) { if (!isLeaf(node)) { node.classList.toggle('open', action === 'open'); } });
                }
            });
        });

    }

    function isLeaf(node) { return !$('ul', node); }
    function leavesOf(node) { return isLeaf(node) ? [node] : $$('li', node).filter(isLeaf); }

    function setLeaf(node, on) {
        var scene = node.getAttribute('data-scene'), tag = node.getAttribute('data-tag') || node.getAttribute('data-type');
        if (scene) { S.off.scenes[on ? 'delete' : 'add'](scene); }
        if (tag) {
            S.off.tags[on ? 'delete' : 'add'](tag);
            // A value's type goes with it (an annotation that names only the type of its values)
            var definition = S.defs[tag] || {};
            if (definition.group) {
                var anyOn = S.types[definition.group].values.some(function (value) { return !S.off.tags.has(value); });
                S.off.tags[anyOn ? 'delete' : 'add'](definition.group);
            }
        }
    }

    // Counts of the results per node, and each node's tick from what is unticked
    function updateTrees() {

        var records = union(), counts = {};
        var add = function (key) { counts[key] = (counts[key] || 0) + 1; };
        records.forEach(function (record) {
            scenesFound(record).forEach(function (i) { add('scene:' + record.film + ':' + i); });
            add('film:' + record.film);
            add('category:' + S.films[record.film].category);
            add('type:' + record.group);
            add('level:' + S.types[record.group].level);
            record.tags.forEach(function (tag) { if (tag !== record.group) { add('tag:' + tag); } });
        });

        var update = function (node) {
            var kind = node.getAttribute('data-kind'), box = $('input', node), key, on;
            if (kind === 'scene') { key = 'scene:' + node.getAttribute('data-scene'); on = !S.off.scenes.has(node.getAttribute('data-scene')); }
            else if (kind === 'film') { key = 'film:' + node.getAttribute('data-film'); }
            else if (kind === 'category') { key = 'category:' + $('.xpNodeName', node).textContent; }
            else if (kind === 'value') { key = 'tag:' + node.getAttribute('data-tag'); on = !S.off.tags.has(node.getAttribute('data-tag')); }
            else if (kind === 'type') { key = 'type:' + node.getAttribute('data-type'); on = !S.off.tags.has(node.getAttribute('data-type')); }
            else { key = 'level:' + $('.xpNodeName', node).textContent; }
            var n = counts[key] || 0;
            $('.xpNodeCount', node).textContent = n ? '(' + n + ')' : '';
            node.classList.toggle('xpEmpty', !n);
            box.disabled = !n;
            if (isLeaf(node)) {
                box.checked = !!n && on; box.indeterminate = false;
            } else {
                var leaves = leavesOf(node).map(function (leaf) { return $('input', leaf); }).filter(function (b) { return !b.disabled; });
                var ticked = leaves.filter(function (b) { return b.checked; }).length;
                box.checked = !!n && ticked === leaves.length && ticked > 0;
                box.indeterminate = ticked > 0 && ticked < leaves.length;
            }
        };
        // Leaves first, then their parents (deepest first)
        ['#xpMovieTree', '#xpTypeTree'].forEach(function (id) {
            var nodes = $$('li', $(id));
            nodes.filter(isLeaf).forEach(update);
            nodes.filter(function (node) { return !isLeaf(node); }).reverse().forEach(update);
        });

    }


    /* ------------------------------------------------------------------------------------------------------------
       Order in Timeline
       ------------------------------------------------------------------------------------------------------------ */

    function setupOrderDialog() {

        var dialog = $('#xpOrderDialog'), list = $('#xpOrderList'), select = $('#xpOrderAdd'), before = '';

        function draw() {
            list.textContent = '';
            S.priority.forEach(function (id, i) {
                var move = function (by) { return function () { S.priority.splice(i, 1); S.priority.splice(i + by, 0, id); draw(); }; };
                list.appendChild(el('li', {}, [
                    el('span', { text: S.types[id].fullName }),
                    el('button', { type: 'button', 'class': 'xpButton xpIconButton', title: 'Earlier', disabled: i === 0, onclick: move(-1) }, [el('span', { 'class': 'icon-angle-up' })]),
                    el('button', { type: 'button', 'class': 'xpButton xpIconButton', title: 'Later', disabled: i === S.priority.length - 1, onclick: move(1) }, [el('span', { 'class': 'icon-angle-down' })]),
                    el('button', { type: 'button', 'class': 'xpButton xpIconButton', title: 'Remove', onclick: function () { S.priority.splice(i, 1); draw(); } }, [el('span', { 'class': 'icon-cancel' })])
                ]));
            });
            select.textContent = '';
            select.appendChild(el('option', { value: '', text: 'Add an annotation type …' }));
            S.typeOrder.forEach(function (id) {
                if (S.priority.indexOf(id) === -1) { select.appendChild(el('option', { value: id, text: S.types[id].fullName })); }
            });
        }

        $('#xpOrder').addEventListener('click', function () { before = S.priority.join(); draw(); dialog.showModal(); });
        select.addEventListener('change', function () { if (select.value) { S.priority.push(select.value); draw(); } });
        $('#xpOrderReset').addEventListener('click', function () { S.priority = []; draw(); });
        $('#xpOrderClose').addEventListener('click', function () { dialog.close(); });
        dialog.addEventListener('close', function () { if (S.priority.join() !== before) { changed(); } });

    }

    // A type's place in the timelines: the chosen ones first, then the ontology's order
    function rankOf(type) {
        var first = S.priority.indexOf(type);
        return first !== -1 ? first - S.priority.length : S.types[type].rank;
    }

    // The tag definitions an instance gets: FrameTrail orders the rows of a Timelines view by the groups' rank
    function definitions() {
        if (!S.priority.length) { return S.defs; }
        var defs = clone(S.defs);
        S.priority.forEach(function (id) { defs[id].rank = rankOf(id); });
        return defs;
    }


    /* ------------------------------------------------------------------------------------------------------------
       FrameTrail instances
       ------------------------------------------------------------------------------------------------------------ */

    function timelinesView() {
        return { type: 'Timelines', name: '', description: '', icon: '', cssClass: '', contentSize: 'large', initClosed: false,
                 collectionFilter: { tags: [], types: [], users: [], text: '' }, filterAspect: 'tags', zoomControls: true };
    }

    function transcriptView(language) {
        return { type: 'Transcript', name: '', description: '', icon: '', cssClass: '', contentSize: 'medium', initClosed: false,
                 transcriptSource: language, showTranscriptSearch: true };
    }

    /* One instance for a film and some of its annotations, as inline data (FrameTrail then fetches nothing).
       options.span: { start, end }, the part of the film it plays (the clip's in and out)
       options.engine: no video, no views: only there to draw rows of the list */
    function createInstance(parent, loaded, records, options) {

        options = options || {};
        var key = 'xpInstance' + (++counter),
            mount = el('div', { id: key, 'class': 'xpMount' }),
            hv = clone(loaded.hv),
            clip = hv.clips[0],
            entry;

        parent.appendChild(mount);

        if (options.engine) {
            hv.clips = [{ resourceId: null, src: null, duration: clip.duration, 'in': 0, out: 0 }];
            hv.contents = []; hv.subtitles = []; hv.chapters = [];
            hv.config.layoutArea = { areaTop: [], areaBottom: [], areaLeft: [], areaRight: [] };
        } else {
            if (options.span && (options.span.start > 0.01 || options.span.end < clip.duration - 0.01)) {
                clip['in'] = options.span.start;
                clip.out = Math.min(options.span.end, clip.duration);
            }
            if (options.name) { hv.meta.name = options.name; }
            hv.chapters = [];
            hv.config.layoutArea = { areaTop: [], areaLeft: [], areaBottom: [timelinesView()], areaRight: loaded.vtt ? [transcriptView(loaded.language)] : [] };
        }
        hv.config.autoplay = false;

        entry = { hypervideo: hv, annotations: records.map(function (record) { return record.raw; }) };
        if (loaded.vtt && !options.engine) { entry.subtitles = {}; entry.subtitles[loaded.language] = loaded.vtt; }

        // One instance starts at a time: what it adds to the page while starting is noted as its own (see "Letting go of an instance")
        var started = starting.then(function () {
            return new Promise(function (resolve, reject) {
                var inst, done = false, bodyBefore = Array.prototype.slice.call(document.body.children), ledger = [];
                var finish = function (error) {
                    if (done) { return; }
                    done = true;
                    clearTimeout(timer);
                    recording = null;
                    if (error) { reject(error); return; }
                    resolve({ key: key, inst: inst, ft: modules[key], ledger: ledger,
                              extras: Array.prototype.slice.call(document.body.children).filter(function (child) { return bodyBefore.indexOf(child) === -1; }) });
                };
                // A player is ready when its video is. A streamed film may take long or never come (offline, blocked): its timelines are drawn before that, so the page goes on after a few seconds and the film arrives when it does. A row-drawing instance has no video and must be ready.
                var timer = setTimeout(function () {
                    finish(!options.engine && modules[key] && document.querySelector('#' + key + ' .timelineList') ? null : new Error('FrameTrail did not start'));
                }, options.engine ? 60000 : 6000);
                recording = ledger;
                try {
                    inst = FrameTrail.init({
                        target: '#' + key, dataPath: DATA, startID: '0',
                        config: clone(S.config), tagdefinitions: definitions(), users: S.index.users,
                        contents: [entry],
                        resources: [{ label: 'Resources', type: 'frametrail', data: S.resources }],
                        extensions: [{ name: 'explorer', settings: { key: key } }]
                    }, 'PlayerLauncher');
                } catch (error) { finish(error); return; }
                inst.on('ready', function () { finish(); });
            });
        });
        starting = started.catch(function () {});
        return started;

    }


    /* ------------------------------------------------------------------------------------------------------------
       Letting go of an instance

       FrameTrail's destroy() (build develop-d07450f) takes a player out of the page but leaves behind what keeps
       all of it in memory, its elements and its annotations: after ten redraws of a film with 8,000 annotations the
       page held 2.6 million elements. What it leaves, and what this page therefore takes away itself:
         1. listeners on window and document (28 per instance: the router's popstate and hashchange, keys, focus,
            fullscreen, …). They are noted while the instance starts (only one starts at a time) and removed here.
            Only the kinds of events FrameTrail's modules listen to are noted, so a library's own listener (a video
            host's "message", say) is never taken for an instance's; Sortable and interact.js are made to add theirs
            before the first instance starts.
         2. the sort and drag handlers of its timelines: Sortable and interact.js keep lists of the elements.
         3. what it put into <body> (the "Choose Resources" dialog).
         4. the global variable timelineList, which FrameTrail sets to the Timelines view it drew last.
       When FrameTrail's destroy() does this itself, this section can go (keep the popstate guard in start()).
       ------------------------------------------------------------------------------------------------------------ */

    var starting = Promise.resolve(),   // the start of the instance before
        recording = null;               // the listeners the starting instance adds
    var INSTANCE_EVENTS = /^(scroll|resize|orientationchange|pointerdown|pointermove|mousemove|mouseup|touchend|click|keydown|keyup|input|change|paste|focus|blur|visibilitychange|pagehide|pageshow|beforeunload|popstate|hashchange|(webkit|moz)?fullscreenchange)$/;

    [window, document].forEach(function (target) {
        var add = target.addEventListener;
        target.addEventListener = function (type, listener, options) {
            if (recording && INSTANCE_EVENTS.test(type)) { recording.push({ target: target, type: type, listener: listener, options: options }); }
            return add.apply(this, arguments);
        };
    });

    // The two libraries add listeners of their own to the document when they are first used: now, not while an instance starts
    try {
        var probe = document.createElement('div');
        document.documentElement.appendChild(probe);
        if (window.Sortable) { window.Sortable.create(probe).destroy(); }
        if (window.interact) { window.interact(probe).draggable({}).unset(); }
        probe.parentNode.removeChild(probe);
    } catch (error) { console.error(error); }

    // The sort and drag handlers of everything inside an element
    function releaseHandlers(root) {
        try {
            if (window.Sortable) {
                [root].concat($$('*', root)).forEach(function (node) { var sortable = window.Sortable.get(node); if (sortable) { sortable.destroy(); } });
            }
            var list = window.interact && window.interact.scope && window.interact.scope.interactables && window.interact.scope.interactables.list;
            (list || []).slice().forEach(function (interactable) {
                var target = interactable.target, context = typeof interactable.context === 'function' ? interactable.context() : null;
                if ((target && target.nodeType === 1 && root.contains(target)) || (context && context.nodeType === 1 && root.contains(context))) { interactable.unset(); }
            });
        } catch (error) { console.error(error); }
    }

    function destroyInstance(instance) {
        if (!instance) { return; }
        if (instance.observer) { instance.observer.disconnect(); }
        var mount = document.getElementById(instance.key);
        if (mount) { releaseHandlers(mount); }
        try { instance.inst.destroy(); } catch (error) { console.error(error); }
        (instance.ledger || []).forEach(function (entry) { entry.target.removeEventListener(entry.type, entry.listener, entry.options); });
        (instance.extras || []).forEach(function (node) { if (node.parentNode) { node.parentNode.removeChild(node); } });
        if (window.timelineList && window.timelineList.nodeType === 1 && !document.contains(window.timelineList)) { window.timelineList = null; }
        delete modules[instance.key];
        mount = document.getElementById(instance.key);
        if (mount) { mount.parentNode.removeChild(mount); }
    }

    function destroyAll() {
        Object.keys(S.players).forEach(function (i) { destroyInstance(S.players[i]); });
        S.players = {};
        // The list's rows are drawn by the hidden instances into the page's own element
        if ($('#xpStage .xpRows')) { releaseHandlers($('#xpStage .xpRows')); }
        S.engines.forEach(destroyInstance);
        S.engines = [];
    }


    /* ------------------------------------------------------------------------------------------------------------
       Results
       ------------------------------------------------------------------------------------------------------------ */

    // What is shown: one item per film, or per scene of a film, each with the records that pass the trees
    function buildItems() {
        var byFilm = {}, items = [];
        union().filter(passes).forEach(function (record) { (byFilm[record.film] = byFilm[record.film] || []).push(record); });
        S.filmOrder.forEach(function (id) {
            var records = byFilm[id], film = S.films[id];
            if (!records) { return; }
            records.sort(function (a, b) { return a.start - b.start || a.end - b.end; });
            var scenes = [];
            film.scenes.forEach(function (scene, i) {
                if (S.off.scenes.has(id + ':' + i)) { return; }
                var own = records.filter(function (record) { return scenesFound(record).indexOf(i) !== -1; });
                if (own.length) { scenes.push({ index: i, records: own }); }
            });
            if (S.unit === 'scene') {
                scenes.forEach(function (scene) { items.push({ film: id, scene: scene.index, records: scene.records, scenes: [scene] }); });
            } else {
                items.push({ film: id, scene: null, records: records, scenes: scenes });
            }
        });
        return items;
    }

    var renderTimer = null;

    // After a tick in a tree: wait until the ticking is done
    function later() {
        clearTimeout(renderTimer);
        renderTimer = setTimeout(function () { S.page = 0; render(); }, 600);
    }

    function changed() {
        clearTimeout(renderTimer);
        renderHeader();
        updateTrees();
        writeAddress();
        return render();
    }

    function render() {

        var token = ++S.token, stage = $('#xpStage');

        destroyAll();
        stage.textContent = '';
        stage.className = '';
        $('#xpFooter').hidden = true;
        $('#xpIntro').hidden = !!S.queries.length;
        $('#xpResults').hidden = !S.queries.length;
        if (!S.queries.length) { idle(); return Promise.resolve(); }

        S.items = buildItems();
        if (!S.items.length) {
            stage.appendChild(el('p', { 'class': 'xpNothing', text: union().length ? 'Nothing is ticked in the trees on the left.' : 'No annotations found.' }));
            idle();
            return Promise.resolve();
        }

        busy('Drawing timelines …');
        return breathe().then(function () {
            if (token !== S.token) { return; }
            return S.view === 'list' ? renderList(token) : renderPlayers(token);
        }).then(function () {
            if (token === S.token) { idle(); }
        }).catch(function (error) {
            if (token === S.token) { idle(); console.error(error); stage.appendChild(el('p', { 'class': 'xpNothing', text: 'This could not be shown: ' + error.message })); }
        });

    }


    /* ---- Shot durations as a histogram ----
       AdA's explorer drew the row of shot durations as bars as high as the shot is long, against the longest one shown
       (specialTypesToRenderAsBarchart in its config). FrameTrail draws a bar per annotation, as high as the row; the
       page sets the heights. */

    var HISTOGRAM = 'ada-shotduration';

    function histogram(root) {
        $$('.userTimelineWrapper[data-row-id="' + HISTOGRAM + '"]', root).forEach(function (row) {
            if (row.classList.contains('xpHistogram')) { return; }
            var bars = $$('.compareTimelineElement', row), longest = 0;
            var lengths = bars.map(function (bar) {
                var length = parseFloat(bar.getAttribute('data-end')) - parseFloat(bar.getAttribute('data-start'));
                if (length > longest) { longest = length; }
                return length;
            });
            if (!(longest > 0)) { return; }
            row.classList.add('xpHistogram');
            bars.forEach(function (bar, i) {
                var piece = $('.tagValue', bar);
                if (piece) { piece.style.height = Math.max(2, 100 * lengths[i] / longest) + '%'; }
            });
        });
    }

    // A player draws its timelines again now and then (a change of its size): the heights are set again
    function keepHistogram(instance) {
        var area = $('#' + instance.key + ' .areaBottomContainer'), timer = null;
        if (!area) { return; }
        histogram(area);
        instance.observer = new MutationObserver(function () {
            clearTimeout(timer);
            timer = setTimeout(function () { histogram(area); }, 100);
        });
        instance.observer.observe(area, { childList: true, subtree: true });
    }


    /* ---- Player view ---- */

    function itemTitle(item) {
        var film = S.films[item.film];
        if (item.scene === null) { return film.title; }
        return film.title + ' › ' + film.scenes[item.scene].number + ': ' + film.scenes[item.scene].title;
    }

    function perPage() { return S.items.length > 1 ? 2 : 1; }

    function renderPlayers(token) {

        var stage = $('#xpStage'), strip = el('div', { 'class': 'xpStrip' });
        stage.className = 'xpPlayers' + (S.items.length > 1 ? ' xpCompare' : '');
        stage.appendChild(strip);

        S.items.forEach(function (item, i) {
            var film = S.films[item.film], bar = null;
            item.head = el('div', { 'class': 'xpItemHead' });
            if (item.scene === null && film.scenes.length > 1) {
                bar = el('div', { 'class': 'xpSceneBar', title: 'Scenes with results: click one to see only that scene' });
                item.scenes.forEach(function (scene) {
                    var data = film.scenes[scene.index];
                    bar.appendChild(el('button', { type: 'button', 'class': 'xpScene', 'data-scene': scene.index,
                        style: 'left:' + (100 * data.start / film.duration) + '%;width:' + (100 * (data.end - data.start) / film.duration) + '%',
                        title: data.number + ': ' + data.title + ' (' + scene.records.length + ')',
                        onclick: function () {
                            if (S.sceneFilter[item.film] === scene.index) { delete S.sceneFilter[item.film]; } else { S.sceneFilter[item.film] = scene.index; }
                            destroyInstance(S.players[i]); delete S.players[i];
                            showPage(S.token);
                        } }));
                });
            }
            item.mount = el('div', { 'class': 'xpPlayer' });
            item.node = el('section', { 'class': 'xpItem' }, [item.head, bar, item.mount]);
            strip.appendChild(item.node);
        });

        S.page = Math.max(0, Math.min(S.page, S.items.length - perPage()));
        return showPage(token);

    }

    // The item's head: its name, the scene it is limited to, how many annotations
    function drawHead(item, shown) {
        var film = S.films[item.film], filtered = item.scene === null && S.sceneFilter[item.film] !== undefined ? film.scenes[S.sceneFilter[item.film]] : null;
        item.head.textContent = '';
        item.head.appendChild(el('span', { 'class': 'xpItemTitle', text: itemTitle(item) + (filtered ? ' › ' + filtered.number + ': ' + filtered.title : '') }));
        item.head.appendChild(el('span', { 'class': 'xpItemCount', text: shown + (shown === 1 ? ' annotation' : ' annotations') }));
        if (filtered) {
            item.head.appendChild(el('button', { type: 'button', 'class': 'xpLink', text: 'Remove scene filter', onclick: function () {
                var i = S.items.indexOf(item);
                delete S.sceneFilter[item.film];
                destroyInstance(S.players[i]); delete S.players[i];
                showPage(S.token);
            } }));
        }
        $$('.xpScene', item.node).forEach(function (button) { button.classList.toggle('active', filtered && String(S.sceneFilter[item.film]) === button.getAttribute('data-scene')); });
    }

    // Instances only for the items in view; the others are let go
    function showPage(token) {

        var strip = $('.xpStrip'), first = S.page, last = Math.min(S.items.length, first + perPage()) - 1, chain = Promise.resolve();
        if (!strip) { return chain; }
        strip.style.setProperty('--xp-page', first);

        Object.keys(S.players).forEach(function (i) {
            if (i < first || i > last) { destroyInstance(S.players[i]); delete S.players[i]; }
        });

        S.items.forEach(function (item, i) {
            if (i < first || i > last || S.players[i]) { return; }
            chain = chain.then(function () {
                if (token !== S.token || S.players[i] || i < S.page || i > S.page + perPage() - 1) { return; }
                var film = S.films[item.film], records = item.records, span = null, filter = item.scene === null ? S.sceneFilter[item.film] : item.scene;
                if (filter !== undefined && filter !== null) {
                    // One scene: its span, and what lies in it
                    var only = item.scenes.filter(function (scene) { return scene.index === filter; })[0];
                    if (only) { records = only.records; span = film.scenes[filter]; }
                } else if (item.scenes.length && film.scenes.length > 1) {
                    // A movie: from its first scene with results to its last
                    span = { start: film.scenes[item.scenes[0].index].start, end: film.scenes[item.scenes[item.scenes.length - 1].index].end };
                }
                drawHead(item, records.length);
                busy('Drawing ' + film.title + ' …');
                return loadFilm(item.film).then(function (loaded) {
                    return createInstance(item.mount, loaded, records, { span: span, name: itemTitle(item) });
                }).then(function (instance) {
                    if (token !== S.token) { destroyInstance(instance); return; }
                    S.players[i] = instance;
                    keepHistogram(instance);
                });
            });
        });

        drawFooter();
        return chain.then(function () { if (token === S.token) { idle(); } });

    }

    function turn(by) {
        var page = Math.max(0, Math.min(S.page + by, S.items.length - perPage()));
        if (page === S.page) { return; }
        S.page = page;
        showPage(S.token);
    }

    function drawFooter() {
        var footer = $('#xpFooter'), indicators = $('#xpIndicators'), many = S.view === 'movie' && S.items.length > perPage();
        footer.hidden = S.view !== 'movie' || S.items.length < 2;
        $('#xpPrev').hidden = $('#xpNext').hidden = !many;
        $('#xpPrev').disabled = S.page === 0;
        $('#xpNext').disabled = S.page >= S.items.length - perPage();
        indicators.textContent = '';
        if (many) {
            S.items.forEach(function (item, i) {
                indicators.appendChild(el('button', { type: 'button', 'class': 'xpIndicator' + (i >= S.page && i < S.page + perPage() ? ' active' : ''), text: String(i + 1), title: itemTitle(item),
                    onclick: function () { S.page = Math.max(0, Math.min(i, S.items.length - perPage())); showPage(S.token); } }));
            });
        }
        $('#xpCount').textContent = 'Total Items: ' + S.items.length;
    }


    /* ---- List view ---- */

    function groupOf(annotation) {
        var tag = (annotation.data.tags || [])[0], definition = S.defs[tag] || {};
        return definition.group || tag;
    }

    // What tells a record and FrameTrail's annotation made of it apart from the others: its times and tags
    function signature(start, end, tags) { return start + '|' + end + '|' + (tags || []).join(','); }

    function renderList(token) {

        var stage = $('#xpStage');
        stage.className = 'xpListView';

        var sortButtons = el('div', { 'class': 'xpPair' }, ['movie', 'type'].map(function (by) {
            return el('button', { type: 'button', 'class': 'xpButton' + (S.sort === by ? ' active' : ''), text: by === 'movie' ? 'Sort by Movie' : 'Sort by Type',
                onclick: function () { if (S.sort !== by) { S.sort = by; changed(); } } });
        }));
        var zoomButtons = el('div', { 'class': 'xpPair' }, [1, 2, 4, 8].map(function (level) {
            return el('button', { type: 'button', 'class': 'xpButton' + (S.zoom === level ? ' active' : ''), text: level === 1 ? 'Fit' : level + 'x', 'data-zoom': level,
                onclick: function () { S.zoom = level; applyZoom(); } });
        }));
        var count = el('span', { 'class': 'xpItemCount' });
        // The rows are FrameTrail's: they take their colours from the theme, which FrameTrail sets inside a player
        var rows = el('div', { 'class': 'xpRows' }),
            themed = el('div', { 'class': 'frametrail-body xpThemed', 'data-frametrail-theme': S.config.theme || 'bright' }, [el('div', { 'class': 'mainContainer' }, [rows])]);
        stage.appendChild(el('div', { 'class': 'xpListTools' }, [zoomButtons, sortButtons, count]));
        stage.appendChild(themed);
        stage.appendChild(el('div', { 'class': 'xpScrollProxy', hidden: true }, [el('div')]));

        // One row per item and type
        var wanted = [];
        S.items.forEach(function (item, order) {
            var types = {};
            item.records.forEach(function (record) { types[record.group] = (types[record.group] || 0) + 1; });
            Object.keys(types).forEach(function (type) { wanted.push({ item: item, order: order, type: type, count: types[type] }); });
        });
        wanted.sort(function (a, b) {
            return S.sort === 'type' ? (rankOf(a.type) - rankOf(b.type) || a.order - b.order) : (a.order - b.order || rankOf(a.type) - rankOf(b.type));
        });
        count.textContent = wanted.length + (wanted.length === 1 ? ' timeline' : ' timelines');

        // One hidden instance per film holds the film's records as FrameTrail's annotations
        var films = [], chain = Promise.resolve(), engineOf = {};
        S.items.forEach(function (item) { if (films.indexOf(item.film) === -1) { films.push(item.film); } });
        films.forEach(function (id) {
            chain = chain.then(function () {
                if (token !== S.token) { return; }
                busy('Drawing ' + S.films[id].title + ' …');
                var seen = new Map();
                S.items.forEach(function (item) { if (item.film === id) { item.records.forEach(function (record) { seen.set(record.key, record); }); } });
                return loadFilm(id).then(function (loaded) {
                    return createInstance($('#xpEngines'), loaded, Array.from(seen.values()), { engine: true });
                }).then(function (instance) {
                    if (token !== S.token) { destroyInstance(instance); return; }
                    S.engines.push(instance);
                    engineOf[id] = { instance: instance, annotations: instance.ft.module('HypervideoModel').annotations.slice() };
                });
            }).then(breathe);
        });

        return chain.then(function () {
            if (token !== S.token) { return; }
            wanted.forEach(function (row) {
                var engine = engineOf[row.item.film], film = S.films[row.item.film], scene = row.item.scene === null ? null : film.scenes[row.item.scene];
                if (!row.item.signatures) {
                    row.item.signatures = new Set(row.item.records.map(function (record) { return signature(record.start, record.end, record.tags); }));
                }
                var annotations = engine.annotations.filter(function (annotation) {
                    return groupOf(annotation) === row.type && row.item.signatures.has(signature(annotation.data.start, annotation.data.end, annotation.data.tags));
                });
                if (!annotations.length) { return; }
                var list = el('div', { 'class': 'timelineList', 'data-zoom-level': '1' }), holder = el('div', { 'class': 'xpRow', 'data-type': row.type, 'data-film': row.item.film }, [list]);
                rows.appendChild(holder);
                engine.instance.ft.module('AnnotationsController').renderAnnotationTimelines(annotations, list, 'tags', 'label', false, [row.type]);
                finishRow(holder, row, film, scene);
                histogram(holder);
            });
            syncScroll(rows);
            applyZoom();
        });

    }

    /* A row as FrameTrail drew it, made the list's own: the film (and scene) in its name, and a box around the row's
       time line that the zoom widens. A row of one scene shows only the scene's time: its time line is as much wider
       than that box as the film is longer than the scene, and moved left by the scene's start. */
    function finishRow(holder, row, film, scene) {
        var wrapper = $('.timelineZoomWrapper', holder), scroller = $('.timelineZoomScroller', holder), name = $('.userLabelText', holder),
            box = el('div', { 'class': 'xpZoomBox' });
        if (name) {
            name.textContent = S.types[row.type].fullName;
            name.parentNode.insertBefore(el('span', { 'class': 'xpRowFilm', text: '– ' + film.title + (scene ? ' › ' + scene.number + ': ' + scene.title : '') }), name.nextSibling);
        }
        wrapper.insertBefore(box, scroller);
        box.appendChild(scroller);
        if (scene) {
            var length = Math.max(0.001, scene.end - scene.start);
            scroller.style.width = (100 * film.duration / length) + '%';
            scroller.style.marginLeft = (-100 * scene.start / length) + '%';
            holder.style.setProperty('--xp-row-start', (100 * scene.start / film.duration) + '%');
            holder.classList.add('xpCropped');
        }
    }

    function applyZoom() {
        $$('#xpStage .xpRow').forEach(function (holder) {
            $('.timelineList', holder).setAttribute('data-zoom-level', String(S.zoom));
            $('.xpZoomBox', holder).style.width = (100 * S.zoom) + '%';
        });
        var proxy = $('#xpStage .xpScrollProxy');
        if (proxy) { proxy.hidden = S.zoom === 1; proxy.firstChild.style.width = (100 * S.zoom) + '%'; }
        $$('#xpStage [data-zoom]').forEach(function (button) { button.classList.toggle('active', Number(button.getAttribute('data-zoom')) === S.zoom); });
    }

    // Zoomed rows scroll sideways together
    function syncScroll(rows) {
        var wrappers = $$('.timelineZoomWrapper', rows).concat($$('#xpStage .xpScrollProxy')), busyScrolling = false;
        wrappers.forEach(function (wrapper) {
            wrapper.addEventListener('scroll', function () {
                if (busyScrolling) { return; }
                busyScrolling = true;
                var left = wrapper.scrollLeft;
                wrappers.forEach(function (other) { if (other !== wrapper && other.scrollLeft !== left) { other.scrollLeft = left; } });
                requestAnimationFrame(function () { busyScrolling = false; });
            });
        });
    }


    /* ------------------------------------------------------------------------------------------------------------
       The address
       ------------------------------------------------------------------------------------------------------------ */

    function byNumber(list, number) {
        var n = parseInt(number, 10);
        return list.filter(function (entry) { return entry.number === n; })[0];
    }

    function filmNumbers(films) {
        return films ? films.map(function (id) { return S.films[id].number; }).join('-') : 'n';
    }

    function serialize() {
        if (!S.queries.length) { return ''; }
        var parts = S.queries.map(function (query) {
            var value;
            if (query.kind === 'm') {
                var film = S.films[query.film];
                value = ['m', film.number,
                    query.scenes ? query.scenes.map(function (i) { return parseInt(film.scenes[i].number, 10); }).join('-') : 'n',
                    query.types && query.types.length ? query.types.map(function (t) { return S.types[t] ? S.types[t].number : t; }).join('-') : 'n'].join('_');
            } else if (query.kind === 't') {
                value = ['t', filmNumbers(query.films), query.text, query.whole ? 'w' : 's', 'n'].join('_');
            } else {
                value = ['v', filmNumbers(query.films), query.fields.map(function (values) {
                    return values.map(function (tag) { return S.index.valueNumbers[tag]; }).join('-');
                }).join('--')].join('_');
            }
            return 'r[]=' + encodeURIComponent(value);
        });
        parts.push('ui=' + (S.ui.legend ? 'k' : '') + (S.ui.colors ? 'f' : '') + (S.ui.scale ? 'h' : '') + (S.ui.charts ? 'c' : ''));
        parts.push('unit=' + S.unit);
        parts.push('view=' + S.view);
        if (S.view === 'list' && S.sort === 'type') { parts.push('sort=type'); }
        if (S.priority.length) { parts.push('pt=' + S.priority.map(function (id) { return S.types[id].number; }).join('-')); }
        return '?' + parts.join('&');
    }

    function writeAddress() {
        var search = serialize();
        if (search === S.address) { return; }
        S.address = search;
        history.pushState(null, '', location.pathname + search);
    }

    function filmsFrom(part) {
        if (!part || part === 'n') { return null; }
        var ids = part.split('-').map(function (number) { var film = byNumber(S.index.films, number); return film ? film.id : null; }).filter(Boolean);
        return ids.length ? ids : undefined;      // undefined: only films that are not here
    }

    function parseQuery(value) {
        var parts = value.split('_'), kind = parts[0];
        if (kind === 'm' && parts.length >= 4) {
            var film = byNumber(S.index.films, parts[1]);
            if (!film) { return null; }
            var scenes = parts[2] === 'n' ? null : parts[2].split('-').map(function (n) { return parseInt(n, 10) - 1; }).filter(function (i) { return i >= 0 && i < film.scenes.length; });
            var types = parts[3] === 'n' ? null : parts[3].split('-').map(function (token) {
                if (token === 'a' || token === 'c') { return token; }
                var n = parseInt(token, 10), id = S.typeOrder.filter(function (t) { return S.types[t].number === n; })[0];
                return id || null;
            }).filter(Boolean);
            if (types && !types.length) { return null; }
            return { kind: 'm', film: film.id, scenes: scenes && scenes.length ? scenes : null, types: types };
        }
        if (kind === 't' && parts.length >= 3) {
            // t_<films>_<text>_<w|s>_n; the text may hold underscores itself
            var tail = parts.slice(2), whole = false;
            if (tail.length > 1 && tail[tail.length - 1] === 'n' && /^[ws]?$/.test(tail[tail.length - 2])) { tail.pop(); }
            if (tail.length > 1 && /^[ws]?$/.test(tail[tail.length - 1])) { whole = tail.pop() === 'w'; }
            var films = filmsFrom(parts[1]), text = tail.join('_').trim();
            if (films === undefined || !text) { return null; }
            return { kind: 't', films: films, text: text, whole: whole };
        }
        if (kind === 'v' && parts.length >= 3) {
            var numbers = {};
            Object.keys(S.index.valueNumbers).forEach(function (tag) { numbers[S.index.valueNumbers[tag]] = tag; });
            var fields = parts.slice(2).join('_').split('--').map(function (field) {
                return field.split('-').map(function (n) { return numbers[parseInt(n, 10)]; }).filter(Boolean);
            }).filter(function (values) { return values.length; });
            var valueFilms = filmsFrom(parts[1]);
            if (valueFilms === undefined || !fields.length) { return null; }
            return { kind: 'v', films: valueFilms, fields: fields };
        }
        return null;
    }

    function applyAddress(search) {
        var params = new URLSearchParams(search), queries = params.getAll('r[]').map(parseQuery).filter(Boolean), ui = params.get('ui');
        S.address = search;
        S.queries = [];
        S.ui = ui === null ? { legend: true, colors: true, scale: false, charts: true }
                           : { legend: ui.indexOf('k') !== -1, colors: ui.indexOf('f') !== -1, scale: ui.indexOf('h') !== -1, charts: ui.indexOf('c') !== -1 };
        S.unit = params.get('unit') === 'scene' ? 'scene' : 'movie';
        S.view = params.get('view') === 'list' ? 'list' : 'movie';
        S.sort = params.get('sort') === 'type' ? 'type' : 'movie';
        S.priority = (params.get('pt') || '').split('-').map(function (number) {
            var n = parseInt(number, 10);
            return S.typeOrder.filter(function (t) { return S.types[t].number === n; })[0];
        }).filter(Boolean);
        resetFilters();
        var chain = Promise.resolve();
        queries.forEach(function (query) {
            chain = chain.then(function () { return runQuery(query); }).then(function () { S.queries.push(query); });
        });
        return chain.then(function () {
            S.address = serialize() || search;
            if (S.address !== search) { history.replaceState(null, '', location.pathname + S.address); }
            renderHeader();
            updateTrees();
            return render();
        }).catch(failed);
    }


    /* ------------------------------------------------------------------------------------------------------------
       The examples of the start page: the nine queries AdA published as exports, as far as they concern these films
       ------------------------------------------------------------------------------------------------------------ */

    var EXAMPLES = [
        { title: 'AdA Filmontology & Video Player Interaction – ‘Occupy Wall Street’', address: '?r[]=m_74_n_a-c&ui=kfc&unit=movie&view=movie',
          text: 'Full range of manual annotations as well as a selection of automatically generated annotations of “Occupy Wall Street”, an activist video that was released with creative commons and can be accessed unrestrictedly. This player view allows to explore the broad range of AdA-Filmontology as well as the different modes of visualisation and annotation-player interaction in the Annotation Explorer.' },
        { title: 'Detailed Video Comparison – Two Occupy Wall Street Videos', address: '?r[]=m_74_n_a-c&r[]=m_75_n_a-c&ui=kfc&unit=movie&view=movie',
          text: 'Comparative view of two accessible video files that offers further insight into the functionality of the Annotation Explorer using two video players at once.' },
        { title: 'Combined Value Search – Sad Music + Close Field Sizes', address: '?r[]=v_n_50--147-148-146&ui=kfc&unit=movie&view=movie',
          text: 'Example for the ‘Value Search’ that allows to find recurring patterns of synchronous annotations across a corpus of different films or within a specific film. Here: music that was perceived as ‘sad’ in combination with close field sizes.' },
        { title: 'Full-Text Search – ‘Wall Street’', address: '?r[]=t_n_wall%20street_s_n&ui=kfc&unit=movie&view=list',
          text: 'Full text search for the term “wall street” in list view. Manual and automatically generated annotations that mention wall street verbally or in which wall street was identified as setting or topic.' },
        { title: 'Full-Text Search – ‘Ship’ (esp. Automated Image Captioning Results)', address: '?r[]=t_n_ship_w_n&ui=kfc&unit=movie&view=movie',
          text: 'Player view of a full text search for “ship”. Among other search results of the automated image captioning (im2txt) that shows various shots of ships within the corpus. Such a search is for example a useful starting point for researching the metaphoric and metonymic dimension of films on the financial crisis.' },
        { title: 'Macro Dynamics Full-Length Feature Film – ‘The Company Men’', address: '?r[]=m_60_n_52-101-0-34-14-33-45-48&ui=kfc&unit=movie&view=list',
          text: 'Macro view of annotation types that allows to analyze and compare various dynamics on the level of whole films. Shot length, optical flow, use of music, image intrinsic movement and other dimensions are juxtaposed.' },
        { title: 'Automatically Generated Annotations – ‘Margin Call’', address: '?r[]=m_63_n_a&ui=kfc&unit=movie&view=list',
          text: 'Overview of all automatically generated annotations for a full feature film. Automatic speech recognition, concept detection (densecap & im2txt), optical flow analysis, shot detection, waveform of the volume (soundenvelope) and sound classification (yamnet).' },
        { title: 'Comparison of Automatically Generated Annotations for several Feature Films', address: '?r[]=m_63_n_101-107-108-100-106&r[]=m_59_n_101-107-108-100-106&r[]=m_60_n_101-107-108-100-106&ui=kfc&unit=movie&view=list&sort=type',
          text: 'Comparative view of automatically generated annotations for a selection of different films. Optical flow analysis, shot detection, waveform of the volume (soundenvelope) and sound classification (yamnet).' },
        { title: 'Automatically Generated vs Manual Annotations – Segments of Music and Speech', address: '?r[]=m_3_n_107-108-1-14&r[]=m_60_n_107-108-1-14&ui=kfc&unit=movie&view=list',
          text: 'Comparative view of automatically generated annotations and independently manufactured manual annotations that allow to explore differences and similarities in human and machine perception.' }
    ];

    function setupExamples() {
        var holder = $('#xpExamples');
        EXAMPLES.forEach(function (example) {
            holder.appendChild(el('a', { 'class': 'xpExample', href: example.address, onclick: function (event) {
                if (event.metaKey || event.ctrlKey || event.shiftKey) { return; }
                event.preventDefault();
                history.pushState(null, '', location.pathname + example.address);
                applyAddress(example.address);
            } }, [el('h4', { text: example.title }), el('p', { text: example.text })]));
        });
    }


    /* ------------------------------------------------------------------------------------------------------------
       Start
       ------------------------------------------------------------------------------------------------------------ */

    function start() {
        busy('Loading …');
        Promise.all([getJSON('explorer/index.json'), getJSON(DATA + 'tagdefinitions.json'), getJSON(DATA + 'config.json'), getJSON(DATA + 'resources/_index.json')]).then(function (got) {
            S.index = got[0]; S.defs = got[1]; S.config = got[2]; S.resources = got[3].resources || {};
            S.index.films.forEach(function (film) { S.films[film.id] = film; S.filmOrder.push(film.id); });
            S.index.levels.forEach(function (level) {
                level.types.forEach(function (entry) {
                    var definition = S.defs[entry.id];
                    S.types[entry.id] = { id: entry.id, label: definition.label, fullName: entry.fullName, number: entry.number, level: level.name, rank: definition.rank,
                        values: Object.keys(S.defs).filter(function (tag) { return S.defs[tag].group === entry.id; }).sort(function (a, b) { return (S.defs[a].rank || 0) - (S.defs[b].rank || 0); }) };
                    S.typeOrder.push(entry.id);
                });
            });
            setupSearch();
            setupHeader();
            setupTrees();
            setupExamples();
            // The address is the page's: a player's router, which listens for the same events after this, would take a step back or forward for a change of its hypervideo and show its overview
            window.addEventListener('popstate', function (event) {
                event.stopImmediatePropagation();
                if (location.search !== S.address) { applyAddress(location.search); }
            });
            window.addEventListener('hashchange', function (event) { event.stopImmediatePropagation(); });
            return applyAddress(location.search);
        }).catch(failed);
    }

    // For checks from outside (plans/film-analysis/check/): what is shown right now
    window.annotationExplorer = {
        state: S,
        shown: function () { return union().filter(passes).map(function (record) { return record.raw.id; }); },
        ledgers: function () {
            return Object.keys(S.players).map(function (i) { return S.players[i]; }).concat(S.engines).map(function (instance) {
                return instance.ledger.map(function (entry) { return (entry.target === window ? 'window' : 'document') + ':' + entry.type; }).sort().join(' ');
            });
        },
        idle: function () { return $('#xpLoading').hidden; }
    };

    if (document.readyState === 'loading') { document.addEventListener('DOMContentLoaded', start); } else { start(); }

})();
