export interface LatLon {
  lat: number;
  lon: number;
}

/** Parkoviště tak, jak ho vrací ParkData (GET /api/v1/lots). */
export interface Lot extends LatLon {
  id: string;
  name: string;
  capacity: number;
  occupied: number;
  freeSpots: number;
  address?: string;
  updatedAt?: string;
}

/** Předpověď z ParkData (GET /api/v1/lots/{id}/forecast?at=). */
export interface Forecast {
  lotId: string;
  at: string;
  predictedFree: number;
  probabilityFree: number;
  lowConfidence?: boolean;
}

/** Jedna položka doporučení posílaná klientovi. */
export interface Recommendation {
  lotId: string;
  name: string;
  lat: number;
  lon: number;
  capacity: number;
  freeSpotsNow: number;
  predictedFree: number;
  probabilityFree: number;
  lowConfidence: boolean;
  driveDistanceM: number;
  walkDistanceM: number;
  driveMin: number;
  walkMin: number;
  arrivalAt: string;
  score: number;
}
