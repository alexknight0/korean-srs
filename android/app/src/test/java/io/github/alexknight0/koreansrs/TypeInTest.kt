package io.github.alexknight0.koreansrs

import io.github.alexknight0.koreansrs.typein.Op
import io.github.alexknight0.koreansrs.typein.TypeIn
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** Runs the cases in shared/typein-cases.json, the same file docs/test/ runs against docs/typein.js. */
class TypeInTest {
    private val doc: JsonObject = Json.parseToJsonElement(
        checkNotNull(javaClass.classLoader.getResourceAsStream("typein-cases.json")) { "typein-cases.json missing from test resources" }
            .readBytes().decodeToString()
    ).jsonObject

    @Test
    fun normalizeCases() {
        val cases = doc["normalize"]!!.jsonArray
        assertTrue(cases.isNotEmpty())
        for (c in cases) {
            val o = c.jsonObject
            assertEquals(o["expected"]!!.jsonPrimitive.content, TypeIn.normalize(o["input"]!!.jsonPrimitive.content), "normalize ${o["input"]}")
        }
    }

    @Test
    fun gradeAndDiffCases() {
        val cases = doc["cases"]!!.jsonArray
        assertTrue(cases.size >= 10)
        for (c in cases) {
            val o = c.jsonObject
            val input = o["input"]!!.jsonPrimitive.content
            val answer = o["answer"]!!.jsonPrimitive.content
            assertEquals(o["grade"]!!.jsonPrimitive.boolean, TypeIn.grade(input, answer), "grade '$input' vs '$answer'")
            val expected = (o["ops"] as JsonArray).map { op ->
                val a = op.jsonArray
                Triple(a[0].jsonPrimitive.content, a[1].jsonPrimitive.content, a[2].jsonPrimitive.content)
            }
            val actual = TypeIn.diff(input, answer).map { Triple(it.op.name.lowercase(), it.typed, it.answer) }
            assertEquals(expected, actual, "diff '$input' vs '$answer'")
        }
    }

    @Test
    fun opsCoverAllKinds() {
        val ops = doc["cases"]!!.jsonArray.flatMap { c -> c.jsonObject["ops"]!!.jsonArray.map { it.jsonArray[0].jsonPrimitive.content } }.toSet()
        assertEquals(Op.entries.map { it.name.lowercase() }.toSet(), ops, "the shared cases should exercise every op")
    }
}
