import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const [posts, comments, reactions] = await Promise.all([
    prisma.feedPost.count(),
    prisma.feedComment.count(),
    prisma.feedReaction.count(),
  ]);
  const top = await prisma.feedComment.groupBy({
    by: ["postId"],
    _count: true,
    orderBy: { _count: { postId: "desc" } },
    take: 5,
  });
  console.log(JSON.stringify({ posts, comments, reactions, top }, null, 2));
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
