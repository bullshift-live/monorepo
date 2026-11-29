import type { Service } from "./g2-replies"

export type Arrival = {id:string; service:Service; until:number}
export const arrivalWindow = 5000
export const rotationPeriod = 1600

export function arrivalServices(arrivals: Arrival[], now: number, elapsed: number, reduced: boolean) {
  const services = [...new Set(arrivals.filter(item => now < item.until).map(item => item.service))].sort()
  if (services.length < 2 || reduced) return services
  return [services[Math.floor(elapsed / rotationPeriod) % services.length]]
}
