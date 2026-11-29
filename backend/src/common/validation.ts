import { BadRequestException } from "@nestjs/common";

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new BadRequestException("Expected a JSON object");
  return value as Record<string, unknown>;
}

export function stringField(value: unknown, name: string, max: number, min = 1): string {
  if (typeof value !== "string" || value.trim().length < min || value.length > max)
    throw new BadRequestException(`Invalid field ${name}`);
  return value.trim();
}

export function uuidField(value: unknown, name: string): string {
  const id = stringField(value, name, 36);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))
    throw new BadRequestException(`Invalid field ${name}`);
  return id;
}
