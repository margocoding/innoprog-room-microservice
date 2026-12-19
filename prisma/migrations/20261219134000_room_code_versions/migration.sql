-- CreateTable
CREATE TABLE "room_code_versions" (
    "id" BIGSERIAL NOT NULL,
    "roomId" TEXT NOT NULL,
    "taskKey" TEXT NOT NULL,
    "language" "Language" NOT NULL,
    "code" BYTEA NOT NULL,
    "lines" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "room_code_versions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "room_code_versions_lookup" ON "room_code_versions"("roomId", "taskKey", "id" DESC);

-- AddForeignKey
ALTER TABLE "room_code_versions" ADD CONSTRAINT "room_code_versions_roomId_fkey" FOREIGN KEY ("roomId") REFERENCES "rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;
