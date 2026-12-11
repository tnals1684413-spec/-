(() => {
  function deepFreeze(value) {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
      Object.values(value).forEach(deepFreeze);
      Object.freeze(value);
    }
    return value;
  }

  globalThis.CODE_LENS_GAMES = deepFreeze([
  {
    id: "builtin:game:super-mario-odyssey",
    type: "game",
    origin: "builtin",
    name: "Super Mario Odyssey",
    aliases: [],
    category: null,
    description: null,
    imagePath: null,
    imageBlobId: null,
    officialUrl: null,
    dataUpdatedAt: null,
    source: null,
    developer: "Nintendo EPD",
    publisher: "Nintendo",
    genre: ["Platformer"],
    platforms: ["Nintendo Switch"],
    releaseDate: "2017-10-27"
  },
  {
    id: "builtin:game:the-legend-of-zelda-tears-of-the-kingdom",
    type: "game",
    origin: "builtin",
    name: "The Legend of Zelda: Tears of the Kingdom",
    aliases: [],
    category: null,
    description: null,
    imagePath: null,
    imageBlobId: null,
    officialUrl: null,
    dataUpdatedAt: null,
    source: null,
    developer: "Nintendo EPD",
    publisher: "Nintendo",
    genre: ["Action-adventure"],
    platforms: ["Nintendo Switch"],
    releaseDate: "2023-05-12"
  },
  {
    id: "builtin:game:animal-crossing-new-horizons",
    type: "game",
    origin: "builtin",
    name: "Animal Crossing: New Horizons",
    aliases: [],
    category: null,
    description: null,
    imagePath: null,
    imageBlobId: null,
    officialUrl: null,
    dataUpdatedAt: null,
    source: null,
    developer: "Nintendo EPD",
    publisher: "Nintendo",
    genre: ["Social simulation"],
    platforms: ["Nintendo Switch"],
    releaseDate: "2020-03-20"
  }
  ]);
})();
