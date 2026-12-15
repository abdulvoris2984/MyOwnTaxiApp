import { describe, expect, it } from "vitest";
import { mapNominatimItem, mapNominatimList } from "./nominatim.provider";
import { mapPhotonCollection } from "./photon.provider";

// Реальный ответ локального Photon 1.3.0 по Ташкенту на запрос «Амира Темура 4»
const PHOTON_TASHKENT_FIXTURE = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      properties: {
        osm_type: "W",
        osm_id: 241929662,
        osm_key: "highway",
        osm_value: "service",
        type: "street",
        name: "Амира Темура 4-й проезд",
        locality: "Кашгар (Ц-4)",
        city: "Кашгар махалля",
        country: "Узбекистан",
        postcode: "100078",
        countrycode: "UZ",
        // У Photon порядок [minLon, maxLat, maxLon, minLat]
        extent: [69.2794832, 41.3183974, 69.2811438, 41.3180768],
      },
      geometry: { type: "Point", coordinates: [69.2803075, 41.3182142] },
    },
    {
      type: "Feature",
      properties: {
        osm_type: "W",
        osm_id: 32491447,
        osm_key: "building",
        osm_value: "residential",
        type: "house",
        housenumber: "4",
        street: "Амира Темура 4-й проезд",
        locality: "Амир Темур",
        city: "Кашгар махалля",
        country: "Узбекистан",
        postcode: "100000",
        countrycode: "UZ",
        extent: [69.2808385, 41.3194571, 69.2811283, 41.3188816],
      },
      geometry: { type: "Point", coordinates: [69.2809893, 41.3191865] },
    },
    {
      type: "Feature",
      properties: {
        osm_type: "N",
        osm_id: 8944248099,
        osm_key: "shop",
        osm_value: "clothes",
        type: "house",
        housenumber: "4",
        name: "Mark Formelle",
        street: "Амира Темура 4-й проезд",
        locality: "Амир Темур",
        city: "Кашгар махалля",
        country: "Узбекистан",
        postcode: "100000",
        countrycode: "UZ",
      },
      geometry: { type: "Point", coordinates: [69.2810162, 41.3190548] },
    },
  ],
};

// Фикстура Nominatim jsonv2: строковые lat/lon и boundingbox [minLat, maxLat, minLon, maxLon]
const NOMINATIM_TASHKENT_FIXTURE = [
  {
    place_id: 101202,
    osm_type: "way",
    osm_id: 32491447,
    lat: "41.3191865",
    lon: "69.2809893",
    category: "building",
    type: "residential",
    place_rank: 30,
    addresstype: "building",
    name: "",
    display_name: "4, Амира Темура 4-й проезд, Юнусабадский район, Ташкент, 100000, Узбекистан",
    address: {
      house_number: "4",
      road: "Амира Темура 4-й проезд",
      city_district: "Юнусабадский район",
      city: "Ташкент",
      postcode: "100000",
      country: "Узбекистан",
      country_code: "uz",
    },
    boundingbox: ["41.3188816", "41.3194571", "69.2808385", "69.2811283"],
  },
];

describe("Мапперы геокодеров (антикоррупционный слой)", () => {
  it("Photon: различает улицу, жилой дом и магазин-POI внутри дома и переворачивает extent в канонический bbox", () => {
    const items = mapPhotonCollection(PHOTON_TASHKENT_FIXTURE);
    expect(items).toHaveLength(3);

    const [street, house, shop] = items;
    expect(street).toMatchObject({
      provider: "photon",
      providerRef: "osm:W:241929662",
      title: "Амира Темура 4-й проезд",
      category: "street",
      precision: "street",
      location: { lat: 41.318214, lon: 69.280308 },
      // minLat (41.318077) теперь строго меньше maxLat (41.318397)
      bbox: [69.279483, 41.318077, 69.281144, 41.318397],
    });

    expect(house).toMatchObject({
      providerRef: "osm:W:32491447",
      title: "Амира Темура 4-й проезд, 4",
      category: "house",
      precision: "house",
    });

    expect(shop).toMatchObject({
      providerRef: "osm:N:8944248099",
      title: "Mark Formelle",
      category: "poi",
      precision: "house",
    });
    expect(shop?.subtitle).toContain("Амира Темура 4-й проезд, 4");
  });

  it("Nominatim: приводит строковые координаты и строковый boundingbox к тому же формату, что у Photon", () => {
    const items = mapNominatimList(NOMINATIM_TASHKENT_FIXTURE);
    expect(items).toHaveLength(1);
    const [house] = items;
    expect(house).toMatchObject({
      provider: "nominatim",
      providerRef: "osm:W:32491447",
      title: "Амира Темура 4-й проезд, 4",
      subtitle: "Ташкент, Юнусабадский район",
      category: "house",
      precision: "house",
      location: { lat: 41.319187, lon: 69.280989 },
      bbox: [69.280839, 41.318882, 69.281128, 41.319457],
    });
    expect(house?.address.countryCode).toBe("UZ");
  });

  it("Nominatim: возвращает null при невалидных координатах", () => {
    expect(mapNominatimItem({ lat: "not-a-number", lon: "69.2" })).toBeNull();
  });
});
