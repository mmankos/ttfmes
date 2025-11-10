import fs from "node:fs";
import { geodistance } from "@mmankos/geodistance";
import axios from "axios";
import pLimit from "p-limit";

export class Ttfmes {
	/**
	 * Initializes a new Scraper instance for scraping city, profile, or event data.
	 *
	 * @param {string} scrapeType - Type of scrape. Must be one of: ["city", "profile", "event"]
	 * @param {object} scrapeParams - Parameters for the scrape, shape depends on scrapeType:
	 *   - if (scrapeType === "city"): { latEst: number, lonEst: number, cityName: string }
	 *   - if (scrapeType === "profile"): { profileID: string }
	 *   - if (scrapeType === "event"): { eventID: string }
	 * @param {object} [options={}] - Optional configuration for concurrency and request pacing:
	 *   @param {number} [options.concurrency=5] - Maximum number of concurrent requests.
	 *   @param {number} [options.minTime=200] - Minimum delay (ms) before each request; set to 0 to disable throttling.
	 *   @param {number} [options.jitter=0.3] - Random variation applied to delay (0.3 = ±30%).
	 *   @param {string|null} [options.outputFile=null] - Optional path to a file where scraped data will be saved.
	 *
	 * @throws {Error} If scrapeType is invalid.
	 * @throws {TypeError|RangeError} If required scrapeParams fields are missing or invalid.
	 *
	 * @example
	 * // Scrape city events with default concurrency/delay
	 * const scraper = new Scraper("city", { cityName: "Košice", latEst: 48.7172272, lonEst: 21.2496774 });
	 *
	 * // Scrape profile events with custom options
	 * const scraperProfile = new Scraper("profile", { profileID: "61cadd296e298b03d8d4ad22" }, { concurrency: 10, minTime: 100, jitter: 0.2, outputFile: "./event.json"});
	 */
	constructor(scrapeType, scrapeParams, options = {}) {
		const {
			concurrency = 5,
			minTime = 200,
			jitter = 0.3,
			outputFile = null,
		} = options;

		this.concurrency = concurrency;
		this.minTime = minTime;
		this.jitter = jitter;
		this.outputFile = outputFile;

		this.limit = pLimit(this.concurrency);

		if (
			scrapeType === undefined ||
			!["city", "profile", "event"].includes(scrapeType)
		) {
			throw new Error(
				`invalid scrapeType value ${scrapeType}. Expected one of: "city", "profile" or "event".`,
			);
		}

		this.scrapeType = scrapeType;
		if (this.scrapeType === "city") {
			const { latEst, lonEst, cityName } = scrapeParams;

			if (typeof cityName !== "string" || !cityName.trim()) {
				throw new TypeError(
					`scrapeParams has invalid "cityName" value ${JSON.stringify(cityName)}: must be a non-empty string.`,
				);
			}

			if (typeof latEst !== "number" || Number.isNaN(latEst)) {
				throw new TypeError(
					`scrapeParams has invalid "latEst" value ${JSON.stringify(latEst)}: must be a valid number.`,
				);
			}
			if (typeof lonEst !== "number" || Number.isNaN(lonEst)) {
				throw new TypeError(
					`scrapeParams has invalid "lonEst" value ${JSON.stringify(lonEst)}: must be a valid number.`,
				);
			}

			if (latEst < -90 || latEst > 90) {
				throw new RangeError(
					`scrapeParams has invalid "latEst" value ${latEst}: must be between -90.0 and 90.0.`,
				);
			}
			if (lonEst < -180 || lonEst > 180) {
				throw new RangeError(
					`scrapeParams has invalid "lonEst" value ${lonEst}: must be between -180.0 and 180.0.`,
				);
			}

			this.cityName = cityName;
			this.cityID = undefined;
			this.latEst = latEst;
			this.lonEst = lonEst;
			this.events = [];
		} else if (this.scrapeType === "profile") {
			const { profileID } = scrapeParams;

			if (typeof profileID !== "string" || !profileID.trim()) {
				throw new TypeError(
					`scrapeParams has invalid "profileID" value ${JSON.stringify(profileID)}: must be a non-empty string.`,
				);
			}

			this.profileID = profileID;
		} else if (this.scrapeType === "event") {
			const { eventID } = scrapeParams;

			if (typeof eventID !== "string" || !eventID.trim()) {
				throw new TypeError(
					`scrapeParams has invalid "eventID" value ${JSON.stringify(eventID)}: must be a non-empty string.`,
				);
			}

			this.eventID = eventID;
		}

		this.requestHeaders = {
			"User-Agent": "Mozilla/5.0",
			Accept: "application/vnd.tootoot.v2+json",
			"Accept-Language": "en",
			"Accept-Encoding": "gzip, deflate, br, zstd",
			Origin: "https://tootoot.fm",
			Connection: "keep-alive",
			"Sec-Fetch-Dest": "empty",
			"Sec-Fetch-Mode": "no-cors",
			"Sec-Fetch-Site": "cross-site",
		};
	}

	async #determineCityCode() {
		const url = `https://api.tootoot.co/api/search/places?Key=${this.cityName}&Limit=100`;
		const response = await axios.get(url, { headers: this.requestHeaders });
		const cities = response.data.Cities;

		const closestCity = { cityID: undefined, distance: undefined };

		cities?.forEach((possibleCity) => {
			const cityGeodistance = geodistance(
				{
					lat: this.latEst,
					lon: this.lonEst,
				},
				{
					lat: parseFloat(possibleCity.LonLat.Lat),
					lon: parseFloat(possibleCity.LonLat.Lon),
				},
			);

			if (
				closestCity.distance === undefined ||
				cityGeodistance < closestCity.distance
			) {
				closestCity.cityID = possibleCity._id;
				closestCity.distance = cityGeodistance;
			}
		});

		if (!closestCity.cityID) {
			throw new Error(`no city matching ${this.cityName} found`);
		}

		this.cityID = closestCity.cityID;
	}

	#offsetSecondsToTimezoneCode(offsetSeconds) {
		if (!offsetSeconds) {
			return null;
		}

		const sign = offsetSeconds >= 0 ? "+" : "-";
		const absOffset = Math.abs(offsetSeconds);
		const hours = Math.floor(absOffset / 3600);
		const minutes = Math.floor((absOffset % 3600) / 60);
		return `${sign}${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
	}

	#constructUrl(constructorType, constructorParams) {
		if (constructorType === "event") {
			if (
				typeof constructorParams.eventID !== "string" ||
				!constructorParams.eventID.trim()
			) {
				return null;
			}
			return `https://tootoot.fm/sk/events/${constructorParams.eventID}`;
		} else if (constructorType === "eventCoverPhoto") {
			if (
				typeof constructorParams.eventID !== "string" ||
				!constructorParams.eventID.trim() ||
				typeof constructorParams.coverPhotoID !== "string" ||
				!constructorParams.coverPhotoID.trim()
			) {
				return null;
			}
			return `https://ttcdn.b-cdn.net/images/Event/${constructorParams.eventID}/${constructorParams.coverPhotoID}.jpg`;
		} else if (constructorType === "profile") {
			if (
				typeof constructorParams.profileID !== "string" ||
				!constructorParams.profileID.trim() ||
				BigInt(`0x${constructorParams.profileID}`) === 0n
			) {
				return null;
			}
			return `tootoot.fm/${constructorParams.profileID}`;
		} else if (constructorType === "profilePhoto") {
			if (
				typeof constructorParams.profileID !== "string" ||
				!constructorParams.profileID.trim() ||
				BigInt(`0x${constructorParams.profileID}`) === 0n ||
				typeof constructorParams.profilePhotoID !== "string" ||
				!constructorParams.profilePhotoID.trim()
			) {
				return null;
			}
			return `https://ttcdn.b-cdn.net/images/${constructorParams.profileID}/${constructorParams.profilePhotoID}.jpg`;
		} else if (constructorType === "moviePosterPhoto") {
			if (
				typeof constructorParams.eventID !== "string" ||
				!constructorParams.eventID.trim() ||
				typeof constructorParams.moviePosterPhotoID !== "string" ||
				!constructorParams.moviePosterPhotoID.trim()
			) {
				return null;
			}
			return `https://ttcdn.b-cdn.net/images/Event/${constructorParams.eventID}/${constructorParams.moviePosterPhotoID}.jpg`;
		}

		return null;
	}

	#sanitizeTimestamp(ts, minDate, maxDate) {
		const date = new Date(ts);
		if (date.getTime().isNaN) return null;

		const min = minDate ? new Date(minDate) : null;
		const max = maxDate ? new Date(maxDate) : null;

		const validMin = min && !min.getTime().isNaN ? min : null;
		const validMax = max && !max.getTime().isNaN ? max : null;

		if (validMin && date < validMin) return null;
		if (validMax && date > validMax) return null;

		return date.toISOString();
	}

	async #scrapeTickets(eventID) {
		const ticketCountUrl = `https://api.tootoot.co/api/event/${eventID}/eventpricesandcounts`;
		const ticketCountResponse = await axios.get(ticketCountUrl, {
			headers: this.requestHeaders,
		});

		const ticketPrices = ticketCountResponse?.data?.EventPrices;
		const ticketSectors = ticketCountResponse?.data?.EventSectors;

		const tickets = {};

		ticketPrices?.forEach((ticketPrice) => {
			const id = ticketPrice?.Id;
			if (!id) {
				return;
			}

			tickets[id] = {
				id: id,
				name: ticketPrice?.Name,
				is_donate: ticketPrice?.IsDonate,
				price: ticketPrice?.Prices[0]?.Price,
				total_count: 0,
				available_count: 0,
			};
		});

		ticketSectors?.forEach((ticketSector) => {
			ticketSector?.TicketCategories?.forEach((ticketSectorCategory) => {
				const id = ticketSectorCategory?.Id;
				if (!id) {
					return;
				}

				const sectorCategoryTotalCount =
					ticketSectorCategory?.TotalCount;
				const sectorCategoryAvaialbleCount =
					ticketSectorCategory?.AvailableCount;
				if (
					typeof sectorCategoryTotalCount === "number" &&
					!Number.isNaN(sectorCategoryTotalCount)
				) {
					tickets[id].total_count += sectorCategoryTotalCount;
				}
				if (
					typeof sectorCategoryAvaialbleCount === "number" &&
					!Number.isNaN(sectorCategoryAvaialbleCount) &&
					ticketSector?.IsSellingEnabled
				) {
					tickets[id].available_count += sectorCategoryAvaialbleCount;
				}
			});
		});

		return Object.values(tickets);
	}

	async #scrapeEventList() {
		let url;
		let headers;
		if (this.scrapeType === "city") {
			url = `https://api.tootoot.co/api/event/search?categories=&cityId=${this.cityID}&page=0&perPage=9999&since=&till=&withoutStream=true`;
			headers = this.requestHeaders;
		} else if (this.scrapeType === "profile") {
			url = `https://api.tootoot.co/api/event?eventBegin=Future&page=0&perPage=9999&profileId=${this.profileID}`;
			headers = {
				...this.requestHeaders,
				Accept: "application/vnd.tootoot.v2.1+json",
			};
		} else if (this.scrapeType === "event") {
			url = `https://api.tootoot.co/api/event/${this.eventID}`;
			headers = {
				...this.requestHeaders,
				Accept: "application/vnd.tootoot.v2.1+json",
			};
		}
		const response = await axios.get(url, { headers });
		const eventList = Array.isArray(response?.data)
			? response?.data
			: response?.data
				? [response?.data]
				: [];

		const events = [];
		await Promise.all(
			eventList.map(async (eventRecord) =>
				this.limit(async () => {
					if (this.minTime > 0) {
						const randomJitter =
							this.minTime * this.jitter * Math.random();
						const delay = this.minTime + randomJitter;
						await new Promise((resolve) =>
							setTimeout(resolve, delay),
						);
					}

					const data = eventRecord?.Event ?? eventRecord;
					const event = {};
					const eventID = data?._id;

					event.name = data?.ProfileName;
					event.description = data?.About;

					event.cover_photo = this.#constructUrl("eventCoverPhoto", {
						eventID: eventID,
						coverPhotoID: data?.ShareImage,
					});

					event.categories = [];
					data?.Categories?.forEach((categoryRecord) => {
						const category = {};

						category.name = categoryRecord?.Name;
						category.category_type = categoryRecord?.EntityType;

						event.categories.push(category);
					});

					event.keywords = data?.Keywords;

					event.contacts = [];
					data?.Contacts?.forEach((contactRecord) => {
						const contact = {};
						const contactType = contactRecord?.ContactType;

						if (contactType === "EmailContact") {
							contact.value = contactRecord?.EmailAddress;
						} else if (contactType === "PhoneContact") {
							contact.value = contactRecord?.Number;
						} else if (contactType === "WebContact") {
							contact.value = contactRecord?.Url;
							contact.web_contact_tab =
								contactRecord?.WebContactType;
						}

						contact.contact_type = contactType;

						event.contacts.push(contact);
					});

					const timezone = this.#offsetSecondsToTimezoneCode(
						data?.TimeZone,
					);

					event.timestamp = {};
					event.timestamp.timezone = timezone;
					event.timestamp.start = this.#sanitizeTimestamp(
						data?.Begin,
					);
					event.timestamp.end = this.#sanitizeTimestamp(data?.End);

					event.location = {};
					event.location.name = data?.Building?.ProfileName;
					event.location.address = data?.AddressContact?.AddressLine;
					event.location.city = data?.AddressContact?.City;
					event.location.country = data?.AddressContact?.Country;
					event.location.coordinates = {};
					event.location.coordinates.latitude = data?.LonLat?.Lat;
					event.location.coordinates.longitude = data?.LonLat?.Lon;

					event.lineup = [];
					data?.Lineup?.forEach((lineupMemberRecord) => {
						const lineupMember = {};
						const profileID = lineupMemberRecord?.ProfileRef?._id;

						lineupMember.profile = {};
						lineupMember.profile.name =
							lineupMemberRecord?.ProfileRef?.ProfileName;
						lineupMember.profile.profile_photo = this.#constructUrl(
							"profilePhoto",
							{
								profileID: profileID,
								profilePhotoID:
									lineupMemberRecord?.ProfileRef
										?.ProfilePicture,
							},
						);
						lineupMember.profile.profile_url = this.#constructUrl(
							"profile",
							{
								profileID: profileID,
							},
						);

						lineupMember.timestamp = {};
						lineupMember.timestamp.timezone = timezone;
						lineupMember.timestamp.start =
							lineupMemberRecord?.Begin;
						lineupMember.timestamp.end = lineupMemberRecord?.End;
						lineupMember.timestamp.day = lineupMemberRecord?.Day;

						lineupMember.confirmed = lineupMemberRecord?.Confirmed;
						lineupMember.dismissed = lineupMemberRecord?.Dismissed;

						event.lineup.push(lineupMember);
					});

					const movieInfo = data?.MovieInfo;
					if (data?.MovieInfo) {
						event.movie_info = {};
						event.movie_info.local_title = movieInfo?.LocalTitle;
						event.movie_info.original_title =
							movieInfo?.Movie?.OriginalTitle;
						event.movie_info.subtitles = movieInfo?.Subtitles;
						event.movie_info.dubbing = movieInfo?.Dabing;
						event.movie_info.country_of_origin =
							movieInfo?.Movie?.CountryOfOrigin;
						event.movie_info.screen_format =
							movieInfo?.ScreenFormat?.replace(/_/g, "") ||
							undefined;
						event.movie_info.year_of_production =
							movieInfo?.Movie?.YearOfProduction;
						event.movie_info.movie_duration =
							movieInfo?.Movie?.MovieDuration;
						event.movie_info.is_european_movie =
							movieInfo?.Movie?.IsEuropeanMovie;
						event.movie_info.is_premiere = movieInfo?.IsPremiere;
						event.movie_info.age_rating = movieInfo?.AgeRating;
						event.movie_info.directors =
							movieInfo.Movie?.Directors?.map(
								(director) => director.FullName,
							);
						event.movie_info.script_writers =
							movieInfo.Movie?.ScriptWriters?.map(
								(scriptWriter) => scriptWriter.FullName,
							);
						event.movie_info.actors = movieInfo.Movie?.Actors?.map(
							(actor) => actor.FullName,
						);
						event.movie_info.music_composers =
							movieInfo.Movie?.Music?.map(
								(music) => music.FullName,
							);
						event.movie_info.distributor =
							movieInfo?.Distributor?.Name;
						event.movie_info.movie_urls =
							movieInfo.Movie?.ExternalProviders?.map(
								(movie_url) => movie_url.ProviderUrl,
							);
						event.movie_info.movie_poster_photo =
							this.#constructUrl("moviePosterPhoto", {
								eventID: eventID,
								moviePosterPhotoID: movieInfo?.MoviePoster,
							});
					}

					event.ticket = {};
					event.ticket.currency = data?.Currency;
					event.ticket.timestamp = {};
					event.ticket.timestamp.timezone = timezone;
					event.ticket.timestamp.selling_start =
						this.#sanitizeTimestamp(data?.BeginSelling);
					event.ticket.timestamp.selling_end =
						this.#sanitizeTimestamp(data?.EndSelling);
					event.ticket.selling_channel =
						data?.SellingChannelInfo?.SellingChannel;
					event.ticket.is_free =
						event.ticket.selling_channel === "IsFree";
					if (event.ticket.selling_channel === "Tootoot") {
						event.ticket.tickets =
							await this.#scrapeTickets(eventID);
					} else if (
						event.ticket.selling_channel === "ExternalTicketing"
					) {
						event.ticket.external_url =
							data?.SellingChannelInfo?.Url.trim();
					}

					event.event_id = eventID;
					event.event_group_id = data?.EventGroupId;
					event.event_url = this.#constructUrl("event", {
						eventID: eventID,
					});

					events.push(event);
				}),
			),
		);

		if (this.outputFile) {
			await fs.promises.writeFile(
				this.outputFile,
				JSON.stringify(events, null, 2),
				"utf8",
			);
		}

		return events;
	}

	/**
	 * Executes the scraping process based on the initialized scrape type.
	 *
	 * @async
	 * @returns {Promise<object[]>} Resolves with an array of event objects.
	 *
	 * @throws {Error} If the scraping process fails.
	 *
	 * @example
	 * const scraper = new Ttfmes("city", { cityName: "Košice", latEst: 48.7172272, lonEst: 21.2496774 });
	 * const events = await scraper.scrape();
	 * console.log(events.length); // Number of scraped events
	 */
	async scrape() {
		if (this.scrapeType === "city") {
			await this.#determineCityCode();
		}

		return await this.#scrapeEventList();
	}
}
