import { Router } from "express";

export const rootRoutes = Router();

rootRoutes.get("/", (_req, res) => {
  res.json({
    success: true,
    data: {
      project: {
        name: "Lab Unity Server",
        version: "1.0.0",
        description:
          "Production-grade backend for the Lab Unity laboratory network, marketplace, and community platform.",
        owner: "Mern-Unbeatable",
        maintainer: "Backend Team",
        stack: {
          language: "TypeScript",
          runtime: "Node.js 18+",
          framework: "Express.js",
          database: "PostgreSQL + Prisma ORM",
          auth: "JWT + bcryptjs",
          architecture:
            "Modular REST API with middleware, services, validators, and route-based modules",
        },
        contact: {
          email: "info@labunity.be",
          website: "https://labunity.be/",
          linkedin: "https://www.linkedin.com/company/labunity",
          support: "https://labunity.be/contact",
          address: "Chaussée de Bruxelles 176, 6040 Charleroi, Belgium",
          company: "Lab Unity",
          companyVat: "BE 1021.030.215",
        },
      },
      developer: {
        name: "Nayem Islam",
        role: "Backend Developer",
        image:
          "https://avatars.githubusercontent.com/u/94972992?s=400&u=1c5d1ac5bd7bb0ee288146dce9fdbcb83c30d5d6&v=4",
        nodeVersion: process.version,
        generatedAt: new Date().toISOString(),
        contact: {
          email: "inaeem777@gmail.com",
          github: "https://github.com/Nayem707",
          portfolio: "https://Nayem707.github.io",
          address: "Netrakona, Mymensingh, Bangladesh",
        },
      },
    },
  });
});
