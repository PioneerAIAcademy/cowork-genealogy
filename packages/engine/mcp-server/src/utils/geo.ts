// Great-circle distance, shared by place_distance, person_warnings and the place
// resolver (a util cannot import a tool, so it lives here).

const EARTH_RADIUS_KM = 6371;
const KM_TO_MILES = 0.621371;

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

/** Distance between two points in kilometres, unrounded. */
export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

/** Distance between two points, each rounded to a whole number. */
export function haversineDistance(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): { miles: number; kilometers: number } {
  const kilometers = haversineKm(lat1, lon1, lat2, lon2);
  return {
    kilometers: Math.round(kilometers),
    miles: Math.round(kilometers * KM_TO_MILES),
  };
}
