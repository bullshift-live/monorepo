import { Module } from "@nestjs/common";
import { NotionController } from "./notion.controller";
import { NotionStore } from "./notion-store";
import { NotionSync } from "./notion-sync";

@Module({ controllers: [NotionController], providers: [NotionStore, NotionSync] })
export class NotionModule {}
