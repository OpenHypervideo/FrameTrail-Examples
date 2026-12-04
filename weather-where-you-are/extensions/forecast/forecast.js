/**
 * Forecast: tomorrow's weather for the viewer's place, as viewer variables, as a FrameTrail extension.
 *
 * FrameTrail fetches nothing itself. This extension watches the viewer variable "place" (set by the example's
 * question), asks a forecast service for that place, and gives the answer to the film as variables: figures that
 * overlays show through their bindings (forecast.tmax, forecast.gusts, forecast.rain-chart, …) and categories that
 * conditions pick overlays, narration clips and caption cues by (forecast.sky, forecast.wind, …). The thresholds
 * that turn figures into categories are here, so the film's conditions only compare values. A day's sky is its weather
 * code, but rain or snow only when its hours from 6 to 21 bring 0.5 mm or more (less is a dry day), as the service's
 * code can say rain over a day its hourly amounts keep dry, and the film tells both.
 *
 * When no forecast comes (no place chosen yet, the service does not answer, the viewer does not share their
 * position), the categories go back to the defaults the film declares and every figure loses its value: the film
 * then shows what is stored in it, a sample forecast, and forecast.status says "sample".
 *
 * Settings (config.json → extensions → settings):
 *   api     the service's address, with {lat}, {lon} and {place} filled in. The answer is read as Open-Meteo's
 *           forecast API gives it (https://open-meteo.com/en/docs): "daily" with time, weather_code,
 *           temperature_2m_max, temperature_2m_min, sunrise, sunset, sunshine_duration, wind_gusts_10m_max; "hourly"
 *           with time, precipitation, wind_gusts_10m; local times, the first day being today.
 *   places  { <value of "place">: { name, lat, lon } }; the value "here" is the viewer's own position, which the
 *           browser asks them for.
 *   timeout seconds to wait for the service (default 8).
 */
(function() {

    // The variables this extension gives values to. Categories fall back to their declared default.
    var CATEGORIES = ['forecast.sky', 'forecast.temp', 'forecast.wind', 'forecast.rain-time', 'forecast.trend',
                      'forecast.day2.sky', 'forecast.day3.sky', 'forecast.day4.sky'],
        FIGURES    = ['forecast.date', 'forecast.tmax', 'forecast.tmin', 'forecast.gusts', 'forecast.wind-chart', 'forecast.rain-chart',
                      'forecast.rain', 'forecast.sunhours', 'forecast.sun-ring', 'forecast.sunrise', 'forecast.sunset',
                      'forecast.day2.date', 'forecast.day2.tmax', 'forecast.day3.date', 'forecast.day3.tmax',
                      'forecast.day4.date', 'forecast.day4.tmax', 'forecast.updated', 'place.name'];

    /* ---- from the service's answer to values ------------------------------------------------------------ */

    // WMO weather codes, as the service gives them, in four kinds of sky.
    function sky(code) {
        if (code === 0 || code === 1) { return 'clear'; }
        if (code === 2 || code === 3 || code === 45 || code === 48) { return 'cloudy'; }
        if ((code >= 71 && code <= 77) || code === 85 || code === 86) { return 'snow'; }
        return 'rain';
    }

    function round(value) { return Math.round(Number(value)); }

    // Less rain than this (mm, from 6 to 21) is a dry day.
    var DRY = 0.5;

    // The hours of one day, by its date, as { <hour>: index }.
    function hoursOf(hourly, date) {
        var found = {};
        (hourly.time || []).forEach(function(time, index) {
            if (String(time).slice(0, 10) === date) { found[parseInt(String(time).slice(11, 13), 10)] = index; }
        });
        return found;
    }

    // The rain of one day from 6 to 21, in five blocks of three hours; null when the answer has none of its hours.
    function rainOf(hourly, date) {
        var hours = hoursOf(hourly, date);
        if (!Object.keys(hours).length) { return null; }
        return [6, 9, 12, 15, 18].map(function(hour) {
            var sum = 0;
            [0, 1, 2].forEach(function(more) {
                var at = hours[hour + more];
                if (at !== undefined) { sum += Number((hourly.precipitation || [])[at]) || 0; }
            });
            return Math.round(sum * 10) / 10;
        });
    }

    function sum(list) { return list.reduce(function(total, value) { return total + value; }, 0); }

    // The sky of a day: its weather code, but rain or snow only where the day's hours bring some. The service's code
    // and its hourly amounts do not always agree (a code of rain over a day without a drop), and the film tells both.
    function skyOf(code, blocks) {
        var kind = sky(code);
        return ((kind === 'rain' || kind === 'snow') && blocks && sum(blocks) < DRY) ? 'cloudy' : kind;
    }

    /**
     * The values of a forecast: tomorrow (the second day of the answer) and the three days after.
     * Throws when the answer is not one.
     */
    function valuesOf(answer) {

        var daily  = answer && answer.daily,
            hourly = (answer && answer.hourly) || {};

        if (!daily || !Array.isArray(daily.time) || daily.time.length < 2 || !Array.isArray(daily.temperature_2m_max)) {
            throw new Error('not a forecast');
        }

        var day    = 1,
            date   = daily.time[day],
            hours  = hoursOf(hourly, date),
            rain   = rainOf(hourly, date),
            blocks = rain || [0, 0, 0, 0, 0],
            tmax   = round(daily.temperature_2m_max[day]),
            gusts  = round((daily.wind_gusts_10m_max || [])[day] || 0),
            values = {};

        values['forecast.date'] = date;
        values['forecast.tmax'] = tmax;
        values['forecast.tmin'] = round((daily.temperature_2m_min || [])[day]);
        values['forecast.sky']  = skyOf((daily.weather_code || [])[day], rain);
        values['forecast.temp'] = (tmax < 5) ? 'cold' : (tmax < 15) ? 'mild' : (tmax < 25) ? 'warm' : 'hot';

        // Wind: the strongest gust of the day, and the gusts every three hours
        values['forecast.gusts'] = gusts;
        values['forecast.wind']  = (gusts < 30) ? 'calm' : (gusts < 55) ? 'breezy' : 'stormy';
        values['forecast.wind-chart'] = [6, 9, 12, 15, 18, 21].map(function(hour) {
            var at = hours[hour];
            return hour + 'h: ' + ((at === undefined) ? 0 : round((hourly.wind_gusts_10m || [])[at] || 0));
        }).join('\n');

        // Rain: per three hours from 6 to 21, and when most of it falls
        var morning   = blocks[0] + blocks[1],
            afternoon = blocks[2] + blocks[3] + blocks[4],
            total     = morning + afternoon;
        values['forecast.rain']       = Math.round(total * 10) / 10;
        values['forecast.rain-chart'] = [6, 9, 12, 15, 18].map(function(hour, i) { return hour + 'h: ' + blocks[i]; }).join('\n');
        values['forecast.rain-time']  = (total < DRY) ? 'none'
                                      : (morning >= total * 0.3 && afternoon >= total * 0.3) ? 'all-day'
                                      : (morning > afternoon) ? 'morning' : 'afternoon';

        // Sun: hours of sunshine, as a share of the daylight, and when the sun rises and sets (the place's own clock)
        var sunrise  = (daily.sunrise || [])[day],
            sunset   = (daily.sunset || [])[day],
            sunshine = Number((daily.sunshine_duration || [])[day]) || 0,
            daylight = (sunrise && sunset) ? (Date.parse(sunset + 'Z') - Date.parse(sunrise + 'Z')) / 1000 : 0;
        values['forecast.sunhours'] = Math.round(sunshine / 3600);
        values['forecast.sun-ring'] = 'Sunshine: ' + ((daylight > 0) ? Math.max(0, Math.min(100, Math.round(100 * sunshine / daylight))) : 0);
        if (sunrise) { values['forecast.sunrise'] = sunrise; }
        if (sunset)  { values['forecast.sunset'] = sunset; }

        // The three days after, and whether they are warmer or cooler than tomorrow
        var after = [];
        [2, 3, 4].forEach(function(index) {
            if (daily.time[index] === undefined) { return; }
            var max = round(daily.temperature_2m_max[index]);
            values['forecast.day' + index + '.date'] = daily.time[index];
            values['forecast.day' + index + '.tmax'] = max;
            values['forecast.day' + index + '.sky']  = skyOf((daily.weather_code || [])[index], rainOf(hourly, daily.time[index]));
            after.push(max);
        });
        if (after.length) {
            var mean = after.reduce(function(sum, max) { return sum + max; }, 0) / after.length;
            values['forecast.trend'] = (mean - tmax > 2) ? 'warmer' : (mean - tmax < -2) ? 'cooler' : 'same';
        }

        return values;

    }

    FrameTrail.registerExtension('forecast', function(FrameTrail) {

        var settings    = {},
            unsubscribe = null,
            asked       = null,     // the place a forecast was last asked for
            run         = 0;        // only the latest request's answer counts

        function Variables() { return FrameTrail.module('Variables'); }

        // Back to what the film stores: the categories' declared defaults, no figures.
        function sample(status) {
            var declared = Variables().declared,
                values   = {};
            CATEGORIES.forEach(function(name) { values[name] = declared[name] ? declared[name].default : null; });
            FIGURES.forEach(function(name) { values[name] = null; });
            values['forecast.status'] = status || 'sample';
            Variables().set(values);
        }

        function position(place) {
            var known = (settings.places || {})[place];
            if (known) { return Promise.resolve({ name: known.name, lat: known.lat, lon: known.lon }); }
            if (place !== 'here') { return Promise.reject(new Error('no such place: ' + place)); }
            return new Promise(function(resolve, reject) {
                if (!navigator.geolocation) { reject(new Error('this browser tells no position')); return; }
                navigator.geolocation.getCurrentPosition(function(found) {
                    resolve({ name: settings.hereName || 'Where you are', lat: Math.round(found.coords.latitude * 100) / 100, lon: Math.round(found.coords.longitude * 100) / 100 });
                }, function(error) { reject(new Error(error.message || 'the position was not shared')); }, { timeout: 10000, maximumAge: 600000 });
            });
        }

        function ask(where, place) {
            var address = String(settings.api || '').replace('{lat}', encodeURIComponent(where.lat)).replace('{lon}', encodeURIComponent(where.lon)).replace('{place}', encodeURIComponent(place)),
                stop    = (typeof AbortController === 'function') ? new AbortController() : null,
                // FrameTrail clears the page's timers when the hypervideo changes: then the request simply runs on
                timer   = stop ? window.setTimeout(function() { stop.abort(); }, (Number(settings.timeout) || 8) * 1000) : null;
            return fetch(address, stop ? { signal: stop.signal } : {}).then(function(response) {
                if (timer) { window.clearTimeout(timer); }
                if (!response.ok) { throw new Error('the service answered ' + response.status); }
                return response.json();
            });
        }

        // The viewer's place changed (or is known at the start): its forecast, or the sample.
        function load() {

            var place = Variables().get('place'),
                mine  = ++run;

            if (place === asked) { return; }
            asked = place;

            if (place === null) { sample('sample'); return; }

            sample('loading');

            position(place).then(function(where) {
                if (mine !== run) { return; }
                Variables().set({ 'place.name': where.name });
                return ask(where, place).then(function(answer) {
                    if (mine !== run) { return; }
                    var values = valuesOf(answer),
                        now    = new Date();
                    values['forecast.status']  = 'live';
                    values['forecast.updated'] = ('0' + now.getHours()).slice(-2) + ':' + ('0' + now.getMinutes()).slice(-2);
                    Variables().set(values);
                });
            }).catch(function(error) {
                if (mine !== run) { return; }
                console.warn('FrameTrail forecast: no forecast for "' + place + '" (' + (error && error.message) + '); the film shows its sample.');
                sample('sample');
            });

        }

        return {

            init: function(given) {
                settings = given || {};
            },

            onReady: function() {
                if (!Variables() || FrameTrail.getState('companion')) { return; }
                unsubscribe = Variables().subscribe(function(changes) {
                    if (changes.some(function(change) { return change.name === 'place'; })) { load(); }
                });
                load();
            },

            onUnload: function() {
                run++;
                if (unsubscribe) { unsubscribe(); unsubscribe = null; }
            }

        };

    });

    // For tests and tools: the same reading of an answer, without a player.
    if (typeof window !== 'undefined') { window.FrameTrailForecastValues = valuesOf; }

})();
