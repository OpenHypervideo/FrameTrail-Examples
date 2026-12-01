/**
 * Pointer: Field Trip's cursor point, as a FrameTrail extension.
 *
 * An amber dot follows the mouse a moment behind, beside the normal cursor, and becomes a ring over what can be clicked: the pins and the card of the map, the ring in the episodes and the link figures. Only for a mouse: touch never shows it. It fades out with the controls when the viewer is idle, and is not there while editing.
 *
 * Rewritten from the original's custom cursor (#ftPointer in _custom/js/main.js and _custom/css/style.css), https://github.com/OpenHypervideo/FieldTrip. It relies on FrameTrail's class names in OUTLINE and on .userinactive (pointer.css).
 */
(function() {

    var OUTLINE = '.overviewMapMarker, .overviewMapPopup .mapCard, .ftProgressRing, .hotspot-element.hasAction';

    FrameTrail.registerExtension('pointer', function(FrameTrail) {

        var dot = null, shown = false;

        function move(evt) {
            if (evt.pointerType && evt.pointerType !== 'mouse') { return; }
            dot.style.transform = 'translate(' + evt.clientX + 'px, ' + evt.clientY + 'px)';
            if (!shown) {
                // The first position is taken at once, then the dot follows.
                shown = true;
                window.requestAnimationFrame(function() { dot.classList.add('visible'); });
            }
        }

        function over(evt) {
            var target = evt.target && evt.target.closest ? evt.target.closest(OUTLINE) : null;
            dot.classList.toggle('outline', !!target);
        }

        function out(evt) {
            // The mouse left the window.
            if (!evt.relatedTarget) { dot.classList.remove('visible'); shown = false; }
        }

        return {

            init: function() {
                dot = document.createElement('div');
                dot.className = 'ftPointer';
                dot.setAttribute('aria-hidden', 'true');
                document.body.appendChild(dot);
                window.addEventListener('pointermove', move, { passive: true });
                document.addEventListener('pointerover', over, { passive: true });
                document.addEventListener('pointerout', out, { passive: true });
            },

            onChange: {
                editMode: function(mode) { if (dot) { dot.classList.toggle('editing', !!mode); } }
            },

            onUnload: function() {
                window.removeEventListener('pointermove', move);
                document.removeEventListener('pointerover', over);
                document.removeEventListener('pointerout', out);
                if (dot && dot.parentNode) { dot.parentNode.removeChild(dot); }
                dot = null;
            }

        };

    });

})();
