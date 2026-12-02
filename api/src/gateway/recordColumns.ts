import {conformingId} from "../geodb/card"

/**
 * Every column of the feeder's keyed records (geodb-feeder/src/recordKinds.ts, RECORD_COLUMNS) that holds a reference to
 * an entity. Postgres keeps those rows in tables (`user_votes`, `ranks.*`, `proposal_votes`, `spaces`, `subspaces`, ...),
 * never as relations, so a geo-db row carried by one of these properties is geo-db-only and neither backlinks shadows nor
 * gateway serve resolvers may treat it as a KG relation or value. A test holds this list to the feeder file.
 */
export const RECORD_REFERENCE_COLUMNS: readonly string[] = [
	// rankingBlock
	"30a0bcf61226497ea1a9fbdb05be369e",
	"723da53041a149e8bee03243676aec1a",
	"02a37e407aed4aa09dd50080d8a86404",
	"ff6fd916831643b2a87ea23f13254d11",
	// ranking
	"5afd9abadca04814bb03eda81d951d22",
	"c84de538157b4562be0352add400ee2f",
	"e702f42b27a94659a38f3ee7f8aef0b8",
	// rankingItem
	"bc2d175676b04b5386b66ea4a3d6ffb3",
	"3b05db08120843459c70cde796f14b68",
	"565168847c344611964809b17abcf7a8",
	// userVote
	"4bd6d3068a204ff6a62bb084263045bc",
	"46e83cb03e0c46a4a874d7deeb5889dd",
	"59217d4ba84c4fdcbdc3ff6fb3cb83fa",
	// proposalVote
	"c020ebd69bbb4bec8c83db30765aa91b",
	"e033f679eebb40aeaec8c66f9a1d6af9",
	"49a4ffb094684e10843bbc1e4c6a71f8",
	// spaceVotingSettings
	"15ae9fc7333d4d72aeb372321e58db00",
	// spaceTopic, spaceAddress, spaceByAddress
	"0249560173894904a354428215129068",
	"02b0149f64744e4d9ba1574e36e066ad",
	"9c7f59c747a544fd844cbffdeb5bbc48",
	"510ac26058a54a828ac224f97fe25220",
	// proposalAction, proposalStatus, proposalEscalation, proposalVersion
	"235abc0092a248d69e2dbb5c71fd0209",
	"afc49d0ddf9c4affaae9ff963338d7c4",
	"4f742a5f821a469c9c0be0b352ae5b67",
	"49c19599b0694221841396f0db5f9995",
	"c42be9e340d14566b2b9f084004c748b",
	"e35197b9528d4b04a7e8583d0c20a5b9",
	"e95e27260a364e95877b3973746a9ca6",
	// subspace, subspaceTopic
	"2c527e632f3645cdbbc2c2a9806dfc05",
	"ba99f0b8bf4646ed9cdb404da918e5e1",
	"90ee068ad2d44a8b95cf939d2d1ceabb",
]

/** Conformed entity-id set of `RECORD_REFERENCE_COLUMNS` for O(1) exclusion in gateway serve and shadow paths. */
export const RECORD_REFERENCE_COLUMN_SET: ReadonlySet<string> = new Set(
	RECORD_REFERENCE_COLUMNS.map((id) => conformingId("entity", id)),
)
