// Gmail's page does not allow Google Maps frames, so the panel shows this
// extension page, which holds the map for the place in its address.
var place = new URLSearchParams(location.search).get("q") || "";
var frame = document.createElement("iframe");
frame.title = "Map of " + place;
frame.referrerPolicy = "no-referrer";
frame.src = "https://www.google.com/maps?output=embed&q=" + encodeURIComponent(place.slice(0, 200));
document.body.appendChild(frame);
