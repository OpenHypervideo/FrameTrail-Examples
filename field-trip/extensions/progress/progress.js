/**
 * Progress: Field Trip's watch progress and its two rings, as a FrameTrail extension.
 *
 * It keeps, in this browser, where the viewer left each episode, and shows it as the original did:
 * - On the round card of the overview map, an amber arc for the part up to there and a dot for each link into another episode, filled once that point is passed. A click on the card goes on from there; an episode left in its last 3 s starts again from 0.
 * - In the episode, a ring that is the player's control: the arc is the time, a click on the ring seeks, the button in its middle plays and pauses, a click on a link's dot goes to 3 s before the link. Only the ring and the button take clicks: link figures under the rest of the disc stay clickable.
 *
 * Rewritten from the original's _custom/js/main.js (updateEpisodeTimings, updateEpisodeCircles, initPlayCircle, updatePlayCircle) and _custom/css/player.css, https://github.com/OpenHypervideo/FieldTrip. What the rings show is the last position, as there: going back shrinks them.
 *
 * It relies on FrameTrail's internals RouteNavigation.hypervideoID and resolveDataURL, Database.hypervideos[id].hypervideoData, HypervideoController (currentTime, isPlaying, play, pause), HypervideoModel (duration, offsetIn) and the events timeupdate, play, pause and ended, and on the class names in progress.css.
 */
(function() {

    var NS            = 'http://www.w3.org/2000/svg',
        KEY           = 'fieldtrip-progress:',   // + the data folder's address: every example on the site shares one origin
        SAVE_EVERY    = 5000,    // ms between writes while an episode plays
        END_MARGIN    = 3,       // s: an episode left this close to its end counts as finished
        LINK_LEAD     = 3,       // s: a link's dot goes to this long before the link
        RESUME_WINDOW = 15000,   // ms: a click on a card resumes the episode that opens within this time
        CARD          = { size: 290, r: 143, dot: 8 },     // drawn at 290 px, shown at the card's size
        RING          = { size: 180, r: 88, dot: 16 };

    FrameTrail.registerExtension('progress', function(FrameTrail) {

        var store      = { v: 1, episodes: {} },
            storageKey = null,
            dirty      = false,
            lastSave   = 0,
            pending    = null,   // { id, time, same, at }: a card was clicked
            ring       = null,   // { element, id, arc, hover, dots, button }
            observer   = null,
            scheduled  = false;

        // FrameTrail's events stop at the first handler that throws: none of these may.
        function safely(fn) {
            return function() {
                try { return fn.apply(this, arguments); }
                catch (error) { console.warn('Progress extension:', error); }
            };
        }

        function module(name) {
            try { return FrameTrail.module(name) || null; } catch (error) { return null; }
        }

        function clamp(x) { return Math.max(0, Math.min(1, x || 0)); }
        function round(x) { return Math.round(x * 100) / 100; }


        /* ---------- The store ---------- */

        function load() {
            var folder;
            try { folder = new URL(module('RouteNavigation').resolveDataURL(''), window.location.href).href; }
            catch (error) { folder = window.location.origin + window.location.pathname; }
            storageKey = KEY + folder;
            try {
                var stored = JSON.parse(window.localStorage.getItem(storageKey));
                if (stored && stored.v === 1 && stored.episodes) { store = stored; }
            } catch (error) { /* no storage: progress lasts for this visit */ }
        }

        function save() {
            if (!dirty || !storageKey) { return; }
            dirty = false;
            lastSave = Date.now();
            try { window.localStorage.setItem(storageKey, JSON.stringify(store)); } catch (error) { /* full or forbidden */ }
        }

        function note(id, time, length) {
            var entry = store.episodes[id], t = round(Math.max(0, Math.min(time, length))), d = round(length);
            if (!entry || entry.time !== t || entry.duration !== d) {
                store.episodes[id] = { time: t, duration: d };
                dirty = true;
            }
        }


        /* ---------- The episodes ---------- */

        function currentID() {
            var route = module('RouteNavigation');
            return (route && route.hypervideoID != null) ? String(route.hypervideoID) : null;
        }

        function inVideo() { return FrameTrail.getState('viewMode') === 'video'; }

        // Read anew each time: the database replaces these objects on every change of hypervideo.
        function dataOf(id) {
            var database = module('Database'),
                entry    = database && database.hypervideos && database.hypervideos[id];
            return (entry && entry.hypervideoData) || null;
        }

        function clipsLength(id) {
            var data = dataOf(id), sum = 0;
            ((data && data.clips) || []).forEach(function(clip) {
                var start = Number(clip['in']) || 0, end = Number(clip.out) || 0;
                sum += (end > start ? end : (Number(clip.duration) || 0)) - start;
            });
            return sum;
        }

        function lengthOf(id) {
            if (id === currentID()) {
                var model = module('HypervideoModel');
                if (model && model.duration > 0) { return model.duration; }
            }
            return clipsLength(id);
        }

        // The start times of the links into other episodes.
        function linksOf(id) {
            var data = dataOf(id), times = [];
            ((data && data.contents) || []).forEach(function(item) {
                var body       = item.body || {},
                    attributes = body['frametrail:attributes'] || {},
                    selector   = (item.target && item.target.selector && item.target.selector.value) || '',
                    match      = /(?:^|&)t=([\d.]+)/.exec(selector);
                if (body['frametrail:type'] === 'hotspot' && attributes.action === 'jumpToHypervideo' && match) {
                    times.push(parseFloat(match[1]));
                }
            });
            return times.sort(function(a, b) { return a - b; });
        }

        function offsetIn() {
            var model = module('HypervideoModel');
            return (model && model.offsetIn) || 0;
        }

        function timeNow() {
            var controller = module('HypervideoController');
            return controller ? Math.max(0, controller.currentTime - offsetIn()) : 0;
        }

        function seek(time) {
            var controller = module('HypervideoController');
            if (controller) { controller.currentTime = offsetIn() + Math.max(0, time); }
        }

        function finished(entry, length) { return entry.time >= length - END_MARGIN; }


        /* ---------- Drawing ---------- */

        function svg(tag, attributes, parent) {
            var element = document.createElementNS(NS, tag);
            Object.keys(attributes).forEach(function(name) { element.setAttribute(name, attributes[name]); });
            if (parent) { parent.appendChild(element); }
            return element;
        }

        // An arc from 12 o'clock, clockwise (the circle is turned by -90°).
        function setArc(circle, r, fraction) {
            var length = 2 * Math.PI * r;
            circle.style.strokeDasharray = length + ' ' + length;
            circle.style.strokeDashoffset = length * (1 - clamp(fraction));
        }

        function drawDot(parent, size, r, dotR, fraction, className) {
            var c = size / 2, angle = (360 * clamp(fraction) - 90) * Math.PI / 180;
            return svg('circle', { 'class': className, cx: round(c + r * Math.cos(angle)), cy: round(c + r * Math.sin(angle)), r: dotR }, parent);
        }


        /* ---------- The card on the map ---------- */

        function cardID(card) {
            var link  = card.querySelector('a.hypervideoIcon[href]'),
                match = link && /hypervideo=([^&]+)/.exec(link.getAttribute('href'));
            return match ? decodeURIComponent(match[1]) : null;
        }

        function decorateCard(card) {
            if (card.querySelector('.ftProgressCard')) { return; }
            var id = cardID(card), length = id ? lengthOf(id) : 0;
            if (!(length > 0)) { return; }

            var entry = store.episodes[id],
                time  = entry ? entry.time : 0,
                c     = CARD.size / 2,
                root  = svg('svg', { 'class': 'ftProgressCard', viewBox: '0 0 ' + CARD.size + ' ' + CARD.size, 'aria-hidden': 'true' }),
                arc   = svg('circle', { 'class': 'ftCardArc', cx: c, cy: c, r: CARD.r, transform: 'rotate(-90 ' + c + ' ' + c + ')' }, root),
                dots  = linksOf(id).map(function(t) {
                    var dot = drawDot(root, CARD.size, CARD.r, CARD.dot, t / length, 'ftCardDot');
                    dot._time = t;
                    return dot;
                });

            // As in the original, the arc grows once the card is open (progress.css delays it by 500 ms).
            setArc(arc, CARD.r, 0);
            card.appendChild(root);
            root.getBoundingClientRect();
            root.classList.add('grow');
            setArc(arc, CARD.r, time / length);
            dots.forEach(function(dot) { dot.classList.toggle('passed', !!entry && time >= dot._time); });
        }

        function apply() {
            scheduled = false;
            document.querySelectorAll('.overviewMapPopup .mapCard').forEach(decorateCard);
            if (inVideo()) { buildRing(); }
        }

        function schedule() {
            if (scheduled) { return; }
            scheduled = true;
            window.requestAnimationFrame(safely(apply));
        }

        // Before FrameTrail's own handler on the card, which opens the episode: remember where to go on from.
        function cardClicked(evt) {
            var card = evt.target && evt.target.closest && evt.target.closest('.overviewMapPopup .mapCard');
            pending = null;
            if (!card || evt.target.closest('.hypervideoOptions') || FrameTrail.getState('editMode')) { return; }
            var id = cardID(card), entry = id && store.episodes[id], length = id ? lengthOf(id) : 0;
            if (!entry || !(length > 0)) { return; }
            var same = (id === currentID());
            if (finished(entry, length)) {
                pending = { id: id, time: 0, same: same, at: Date.now() };
            } else if (entry.time > 0 && !same) {
                // The open episode keeps its own playhead, which is where it was left.
                pending = { id: id, time: entry.time, same: false, at: Date.now() };
            }
        }

        // The view changes to the video before the new episode is reported, so each of the two takes only its own case.
        function takePending(id, same) {
            if (!pending) { return null; }
            if (Date.now() - pending.at > RESUME_WINDOW) { pending = null; return null; }
            if (pending.id !== id || pending.same !== same) { return null; }
            var p = pending;
            pending = null;
            return p;
        }


        /* ---------- The ring in the episode ---------- */

        function fractionAt(evt, element) {
            var box = element.getBoundingClientRect(),
                x   = evt.clientX - (box.left + box.width / 2),
                y   = evt.clientY - (box.top + box.height / 2);
            return (Math.atan2(x, -y) / (2 * Math.PI) + 1) % 1;
        }

        function buildRing() {
            var container = document.querySelector(FrameTrail.getState('target') + ' .videoContainer'),
                id        = currentID();
            if (!container || !id) { return; }
            if (ring && ring.id === id && ring.element.parentNode === container) { return; }
            if (ring && ring.element.parentNode) { ring.element.parentNode.removeChild(ring.element); }

            var length  = lengthOf(id),
                c       = RING.size / 2,
                turn    = 'rotate(-90 ' + c + ' ' + c + ')',
                element = document.createElement('div'),
                root    = svg('svg', { viewBox: '0 0 ' + RING.size + ' ' + RING.size, 'aria-hidden': 'true' }, element),
                button  = document.createElement('button');

            element.className = 'ftProgressRing';
            svg('circle', { 'class': 'ftRingTrack', cx: c, cy: c, r: RING.r }, root);
            var hover = svg('circle', { 'class': 'ftRingHover', cx: c, cy: c, r: RING.r, transform: turn }, root),
                arc   = svg('circle', { 'class': 'ftRingArc', cx: c, cy: c, r: RING.r, transform: turn }, root),
                band  = svg('circle', { 'class': 'ftRingBand', cx: c, cy: c, r: RING.r }, root),
                dots  = linksOf(id).map(function(t) {
                    var dot = drawDot(root, RING.size, RING.r, RING.dot, t / length, 'ftRingDot');
                    dot._time = t;
                    return dot;
                });

            button.type = 'button';
            button.className = 'ftRingButton';
            element.appendChild(button);
            setArc(hover, RING.r, 0);

            band.addEventListener('pointermove', safely(function(evt) {
                element.classList.add('ftRingHovering');
                setArc(hover, RING.r, fractionAt(evt, root));
            }));
            band.addEventListener('pointerleave', function() { element.classList.remove('ftRingHovering'); });
            band.addEventListener('click', safely(function(evt) {
                seek(fractionAt(evt, root) * lengthOf(id));
            }));
            dots.forEach(function(dot) {
                dot.addEventListener('click', safely(function() { seek(dot._time - LINK_LEAD); }));
            });
            button.addEventListener('click', safely(function() {
                var controller = module('HypervideoController');
                if (!controller) { return; }
                if (controller.isPlaying) { controller.pause(); } else { controller.play(); }
            }));
            // FrameTrail's own clicks on the video (play, pause) are not meant.
            element.addEventListener('click', function(evt) { evt.stopPropagation(); });

            container.appendChild(element);
            ring = { element: element, id: id, arc: arc, dots: dots, button: button };
            updateRing();
            updatePlaying();
        }

        function updateRing() {
            if (!ring || !ring.element.isConnected || ring.id !== currentID()) { return; }
            var time = timeNow(), length = lengthOf(ring.id);
            if (!(length > 0)) { return; }
            setArc(ring.arc, RING.r, time / length);
            ring.dots.forEach(function(dot) { dot.classList.toggle('passed', time >= dot._time); });
        }

        // During the play and pause events the controller has not changed isPlaying yet: they say what it will be.
        function updatePlaying(playing) {
            if (!ring) { return; }
            if (typeof playing !== 'boolean') {
                var controller = module('HypervideoController');
                playing = !!(controller && controller.isPlaying);
            }
            ring.element.classList.toggle('playing', playing);
            ring.button.setAttribute('aria-label', playing ? 'Pause' : 'Play');
        }


        /* ---------- Following playback ---------- */

        function track() {
            var id = currentID();
            if (!id || !inVideo() || FrameTrail.getState('editMode')) { return; }
            var length = lengthOf(id);
            if (length > 0) { note(id, timeNow(), length); }
        }

        var onTime = safely(function() {
            track();
            updateRing();
            if (Date.now() - lastSave > SAVE_EVERY) { save(); }
        });

        var onPlayOrPause = safely(function(evt) {
            track();
            save();
            updatePlaying(evt.type === 'play');
        });

        var onEnded = safely(function() {
            var id = currentID();
            if (id && inVideo() && !FrameTrail.getState('editMode')) {
                var length = lengthOf(id);
                if (length > 0) { note(id, length, length); }
            }
            save();
            updatePlaying(false);
        });

        var onLeave = safely(function() {
            if (document.visibilityState === 'hidden') { save(); }
        });

        return {

            init: safely(function() {
                load();
                FrameTrail.addEventListener('timeupdate', onTime);
                FrameTrail.addEventListener('play', onPlayOrPause);
                FrameTrail.addEventListener('pause', onPlayOrPause);
                FrameTrail.addEventListener('ended', onEnded);
                document.addEventListener('click', safely(cardClicked), true);
                document.addEventListener('visibilitychange', onLeave);
                window.addEventListener('pagehide', safely(save));
            }),

            onReady: safely(function() {
                // The map draws its card anew for every pin, and the player anew for every episode.
                observer = new MutationObserver(schedule);
                observer.observe(document.body, { childList: true, subtree: true });
                schedule();
            }),

            // Before autoplay: a seek here is where the episode starts.
            onHypervideoChange: safely(function(id) {
                save();
                var resume = takePending(String(id), false);
                if (resume) { seek(resume.time); }
                ring = (ring && ring.element.isConnected) ? ring : null;
                buildRing();
            }),

            onChange: {
                viewMode: safely(function(mode) {
                    save();
                    if (mode === 'video') {
                        // The open episode was opened again from its card: finished, it starts again.
                        var resume = takePending(currentID(), true);
                        if (resume) { seek(resume.time); }
                    }
                    schedule();
                })
            },

            onUnload: safely(function() {
                save();
                if (observer) { observer.disconnect(); }
                FrameTrail.removeEventListener('timeupdate', onTime);
                FrameTrail.removeEventListener('play', onPlayOrPause);
                FrameTrail.removeEventListener('pause', onPlayOrPause);
                FrameTrail.removeEventListener('ended', onEnded);
                if (ring && ring.element.parentNode) { ring.element.parentNode.removeChild(ring.element); }
                ring = null;
            })

        };

    });

})();
