package com.memorynotes.android

import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

/** Every language in res/ has every string of res/values, with the same %1$s / %1$d values (D92). */
class LocalizationTest {
    private val res = File("src/main/res")

    private fun strings(folder: String): Map<String, String> {
        val doc = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(File(res, "$folder/strings.xml"))
        val nodes = doc.getElementsByTagName("string")
        return (0 until nodes.length).map { nodes.item(it) }
            .filter { it.attributes.getNamedItem("translatable")?.nodeValue != "false" }
            .associate { it.attributes.getNamedItem("name").nodeValue to it.textContent }
    }

    private fun values(text: String) = Regex("%\\d\\$[sd]").findAll(text).map { it.value }.sorted().toList()

    @Test fun everyLanguageHasEveryStringWithItsValues() {
        val english = strings("values")
        val languages = res.listFiles()!!.map { it.name }.filter { it.startsWith("values-") && File(res, "$it/strings.xml").exists() }.sorted()
        assertEquals(listOf("values-b+zh+Hans", "values-de", "values-es", "values-fr", "values-ja", "values-ko", "values-pt-rBR"), languages)
        for (folder in languages) {
            val translated = strings(folder)
            assertEquals("$folder names", english.keys.sorted(), translated.keys.sorted())
            for ((name, text) in english) assertEquals("$folder $name", values(text), values(translated.getValue(name)))
        }
    }
}
