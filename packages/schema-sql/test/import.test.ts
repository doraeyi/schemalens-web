import { describe, expect, it } from "vitest";
import { parseSql } from "@schemalens/schema-sql/import";
import { renderSchemaAsSql } from "@schemalens/schema-sql/export";
import { splitSqlStatements } from "../src/import/statementSplitter";

const DDL = `
CREATE TABLE users (
  id bigint PRIMARY KEY,
  email text NOT NULL
);
CREATE TABLE orders (
  id bigint PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users(id)
);
`;

const PG_FUNCTION = `
BEGIN;
CREATE OR REPLACE FUNCTION booking.can_access(p_employee_id varchar, p_type_id integer)
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT booking.is_it_admin(p_employee_id)
      OR EXISTS (SELECT 1 FROM booking.res_type rt WHERE rt.id = p_type_id);
$$;
CREATE FUNCTION booking.touch() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  NEW.updated_at := now(); -- create table inside a body must not count
  RETURN NEW;
END;
$body$;
`;

describe("splitSqlStatements", () => {
  it("treats $$ / $tag$ bodies as one piece", () => {
    const parts = splitSqlStatements(PG_FUNCTION).map((s) => s.text.trim().split(/\s+/).slice(0, 4).join(" "));
    expect(parts).toEqual(["BEGIN;", "CREATE OR REPLACE FUNCTION", "CREATE FUNCTION booking.touch() RETURNS"]);
  });

  it("does not mistake $1 parameters for a dollar quote", () => {
    expect(splitSqlStatements("SELECT $1; SELECT $2;")).toHaveLength(2);
  });

  it("splits on SQL Server GO lines only when asked, and drops them", () => {
    const sql = "CREATE TABLE a (id int)\nGO\nCREATE TABLE b (\n  go int,\n  note varchar(9) DEFAULT 'x\nGO\n'\n)\n  go 2 -- twice\n";
    const parts = splitSqlStatements(sql, { goBatchSeparator: true }).map((s) => s.text.trim());
    expect(parts).toHaveLength(2);
    expect(parts[0]).toBe("CREATE TABLE a (id int)");
    expect(parts[1]).toContain("go int,");
    expect(parts[1]).toContain("'x\nGO\n'");
    expect(splitSqlStatements(sql)).toHaveLength(1);
  });
});

describe("parseSql", () => {
  it("says plainly when the SQL has no CREATE TABLE", async () => {
    const { schema, diagnostics } = await parseSql(PG_FUNCTION, "postgresql");
    expect(schema.tables).toHaveLength(0);
    expect(diagnostics[0]!.message).toContain("沒有 CREATE TABLE");
  });

  it("keeps semicolons inside $$ bodies from splitting the statement", async () => {
    const { schema, diagnostics } = await parseSql(
      `${PG_FUNCTION}\nCREATE TABLE booking.res_type (id integer PRIMARY KEY, manager varchar(20));`,
      "postgresql",
    );
    expect(schema.tables.map((t) => t.name)).toEqual(["res_type"]);
    expect(diagnostics.some((d) => d.message.includes("沒有 CREATE TABLE"))).toBe(false);
  });

  it("turns column-level REFERENCES into relations", async () => {
    const { schema } = await parseSql(DDL, "postgresql");
    expect(schema.relations).toHaveLength(1);
    expect(schema.relations[0]).toMatchObject({
      sourceColumns: ["user_id"],
      targetColumns: ["id"],
    });
  });

  it("uses the dialect's own default schema", async () => {
    const pg = await parseSql(DDL, "postgresql");
    expect(pg.schema.tables.map((t) => t.id)).toEqual(["public.users", "public.orders"]);

    const mysql = await parseSql(DDL, "mysql");
    expect(mysql.schema.tables[0]!.schema).toBe("dbo");
  });

  it("reads SQL Server scripts that separate batches with GO (SSMS Generate Scripts)", async () => {
    const sql = [
      "SET ANSI_NULLS ON",
      "GO",
      "CREATE TABLE [dbo].[Users](",
      "\t[Id] [int] IDENTITY(1,1) NOT NULL,",
      "\t[Name] [nvarchar](50) NULL,",
      " CONSTRAINT [PK_Users] PRIMARY KEY CLUSTERED ([Id] ASC)",
      ") ON [PRIMARY]",
      "GO",
      "CREATE TABLE [dbo].[Posts] ([Id] INT NOT NULL PRIMARY KEY, [UserId] INT NULL)",
      "GO",
    ].join("\r\n");
    const { schema, diagnostics } = await parseSql(sql, "mssql");
    expect(schema.tables.map((t) => t.id)).toEqual(["dbo.Users", "dbo.Posts"]);
    expect(schema.tables[0]!.columns.find((c) => c.name === "Id")).toMatchObject({ primaryKey: true });
    expect(diagnostics.some((d) => d.message.includes("沒有 CREATE TABLE"))).toBe(false);
  });

  it("reads SQL Server foreign keys the parser itself cannot (ALTER TABLE, table-level, column-level)", async () => {
    const sql = [
      "CREATE TABLE [dbo].[Users] ([Id] INT NOT NULL PRIMARY KEY, [Name] NVARCHAR(50) NULL)",
      "GO",
      "CREATE TABLE [dbo].[Teams] ([Id] INT NOT NULL PRIMARY KEY)",
      "GO",
      "CREATE TABLE [dbo].[Posts] (",
      "  [Id] INT NOT NULL PRIMARY KEY,",
      "  [AuthorId] INT NULL CONSTRAINT [FK_Posts_Author] FOREIGN KEY REFERENCES [dbo].[Users] ([Id]) ON DELETE CASCADE,",
      "  [EditorId] INT NULL REFERENCES Users(Id),",
      "  [TeamId] INT NULL,",
      "  [Note] NVARCHAR(20) DEFAULT 'a, b (c)',",
      "  CONSTRAINT [FK_Posts_Team] FOREIGN KEY ([TeamId]) REFERENCES [dbo].[Teams] ([Id]) ON UPDATE NO ACTION",
      ")",
      "GO",
      "CREATE TABLE [dbo].[Members] ([UserId] INT NOT NULL, [TeamId] INT NOT NULL)",
      "GO",
      "ALTER TABLE [dbo].[Members]  WITH CHECK ADD  CONSTRAINT [FK_Members_Users] FOREIGN KEY([UserId])",
      "REFERENCES [dbo].[Users] ([Id])",
      "GO",
      "ALTER TABLE [dbo].[Members] CHECK CONSTRAINT [FK_Members_Users]",
      "GO",
      "ALTER TABLE Members ADD FOREIGN KEY (TeamId) REFERENCES Teams (Id);",
    ].join("\r\n");
    const { schema, diagnostics } = await parseSql(sql, "mssql");
    expect(schema.tables.map((t) => t.name)).toEqual(["Users", "Teams", "Posts", "Members"]);
    expect(schema.tables[2]!.columns.map((c) => c.name)).toEqual(["Id", "AuthorId", "EditorId", "TeamId", "Note"]);
    expect(
      schema.relations.map((r) => `${r.sourceTable}.${r.sourceColumns.join()} -> ${r.targetTable}.${r.targetColumns.join()}`),
    ).toEqual([
      "dbo.Posts.AuthorId -> dbo.Users.Id",
      "dbo.Posts.EditorId -> dbo.Users.Id",
      "dbo.Posts.TeamId -> dbo.Teams.Id",
      "dbo.Members.UserId -> dbo.Users.Id",
      "dbo.Members.TeamId -> dbo.Teams.Id",
    ]);
    expect(schema.relations.map((r) => r.name)).toContain("FK_Members_Users");
    expect(diagnostics).toEqual([]);
  });

  it("keeps relations when our own SQL Server export is imported again", async () => {
    const original = (await parseSql(DDL, "postgresql")).schema;
    const { schema, diagnostics } = await parseSql(renderSchemaAsSql(original, "mssql"), "mssql");
    expect(schema.tables).toHaveLength(2);
    expect(schema.relations).toHaveLength(1);
    expect(diagnostics).toEqual([]);
  });

  it("never marks a primary key column as nullable", async () => {
    const { schema } = await parseSql(
      `CREATE TABLE a (id bigint PRIMARY KEY); CREATE TABLE b (id bigint, PRIMARY KEY (id));`,
      "postgresql",
    );
    for (const table of schema.tables) {
      expect(table.columns.find((c) => c.name === "id")).toMatchObject({ primaryKey: true, nullable: false });
    }
  });
});
