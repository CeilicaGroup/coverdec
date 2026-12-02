-- Semanas posteriores publicadas que se confirmó volver a borrador al regenerar (vacío en los jobs existentes).
ALTER TABLE "PlanningJob" ADD COLUMN "confirmedPublishedWeeks" TEXT[] DEFAULT ARRAY[]::TEXT[];
